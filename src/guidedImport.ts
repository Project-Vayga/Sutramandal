import { normalizeNode } from './layoutEngine';
import { getPalette } from './palettes';
import type { MindmapNode, PaletteKey } from './types';
import { yantraModelApi, yantraVault } from './yantraClient';

export interface ScannedSectionMatch {
  id: string;
  queryTopic: string;
  heading: string;
  pages: string;
  snippet: string;
  fullText: string;
  confirmed: boolean;
}

export type TreeDensity = 'compact' | 'balanced' | 'detailed';

export interface ScanOptions {
  maxBuckets?: number; // 1, 2, 3, or 4 consolidated maps/buckets
  signal?: AbortSignal;
  onProgress?: (msg: string) => void;
}

export interface BuildTreeOptions {
  density?: TreeDensity;
  autoFold?: boolean;
  signal?: AbortSignal;
}

interface AITreeNode {
  title: string;
  summary: string;
  pages?: string;
  children?: AITreeNode[];
}

const CHUNK_TIMEOUT_MS = 90_000;

function extractJsonObject<T>(raw: string): T {
  const cleaned = raw
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1)) as T;
    }
    throw new Error('The AI model returned an invalid JSON structure. Please try again.');
  }
}

function normalizePageMarkers(rawText: string): string {
  return rawText
    .replace(/^#{1,4}\s*Page\s+(\d+)\b.*$/gim, '\n[Page $1]\n')
    .replace(/^---+\s*Page\s+(\d+)\s*---+$/gim, '\n[Page $1]\n')
    .replace(/\f/g, '\n[Page Break]\n');
}

/**
 * Uses 135k-char chunks (~30-35k tokens) so a 240-page tender runs in 4-5 fast passes instead of 18.
 */
function chunkDocument(text: string, maxChunkChars = 135_000): string[] {
  const normalized = normalizePageMarkers(text);
  if (normalized.length <= maxChunkChars) return [normalized];
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < normalized.length) {
    let end = Math.min(cursor + maxChunkChars, normalized.length);
    if (end < normalized.length) {
      const breakAt = normalized.lastIndexOf('\n\n', end);
      if (breakAt > cursor + maxChunkChars * 0.65) end = breakAt;
    }
    chunks.push(normalized.slice(cursor, end));
    cursor = end;
  }
  return chunks;
}

async function runMandalaModel(
  modelCatalogId: string,
  systemPrompt: string,
  userPrompt: string,
  externalSignal?: AbortSignal
): Promise<string> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    throw new Error('Internet connection required for the AI model to analyze documents.');
  }
  if (externalSignal?.aborted) {
    throw new Error('Stopped by user.');
  }
  if (!modelCatalogId) {
    throw new Error('No runnable Kosh model assigned. Open 🔑 Keys & AI in the top bar first.');
  }
  const check = yantraVault.isModelRunnable(modelCatalogId);
  if (!check.ok) {
    throw new Error(check.message || `Model "${modelCatalogId}" is not runnable. Unlock your Key Vault first.`);
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, CHUNK_TIMEOUT_MS);

  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const res = await yantraModelApi.generateWithMeta({
      modelCatalogId,
      systemPrompt,
      userPrompt,
      signal: controller.signal,
    });
    return res.text;
  } catch (err) {
    if (externalSignal?.aborted) {
      throw new Error('Stopped by user.');
    }
    if (timedOut) {
      throw new Error(
        `Model "${modelCatalogId}" timed out after ${Math.round(CHUNK_TIMEOUT_MS / 1000)}s. Try a faster scan model (like Gemini 2.5 Flash) in Keys & AI.`
      );
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * Consolidates overlapping topic bucket labels so Mandala never creates
 * a dozen fragmented tabs when the user requested fewer maps.
 */
function consolidateMatches(
  matches: ScannedSectionMatch[],
  maxBuckets: number,
  fallbackBucketName: string
): ScannedSectionMatch[] {
  if (!matches.length) return matches;
  if (maxBuckets <= 1) {
    const unifiedName = fallbackBucketName || matches[0].queryTopic || 'Consolidated Map';
    return matches.map((m) => ({ ...m, queryTopic: unifiedName }));
  }

  const counts = new Map<string, number>();
  for (const m of matches) {
    const key = m.queryTopic.trim() || 'Overview';
    counts.set(key, (counts.get(key) || 0) + 1);
  }

  if (counts.size <= maxBuckets) return matches;

  const topTopics = Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxBuckets)
    .map(([topic]) => topic);
  const topSet = new Set(topTopics);

  return matches.map((m) => {
    if (topSet.has(m.queryTopic)) return m;
    // Merge minor/overlapping bucket into closest top bucket by shared words, else last top bucket
    const words = new Set(m.queryTopic.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));
    let bestTopic = topTopics[topTopics.length - 1];
    let bestOverlap = 0;
    for (const candidate of topTopics) {
      const cWords = candidate.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
      const overlap = cWords.filter((w) => words.has(w)).length;
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        bestTopic = candidate;
      }
    }
    return { ...m, queryTopic: bestTopic };
  });
}

export async function aiScanDocumentForTopics(
  docText: string,
  userDescription: string,
  modelCatalogId: string,
  options: ScanOptions = {}
): Promise<ScannedSectionMatch[]> {
  const { maxBuckets = 2, signal, onProgress } = options;
  const chunks = chunkDocument(docText);
  const query =
    userDescription.trim() ||
    'Key conceptual sections, structure, requirements, and main takeaways of this document';

  const bucketRule =
    maxBuckets <= 1
      ? `- Assign EVERY match the SAME single consolidated "topic" name (a concise 2-4 word theme derived from the user's request). Do NOT split into multiple topics.`
      : `- Consolidate ALL matches into AT MOST ${maxBuckets} broad, non-overlapping "topic" bucket names. Merge similar or adjacent clauses into the same bucket rather than creating many small topics.`;

  const systemPrompt = `You are an expert document analyst for Mandala, a spatial mindmapping tool.
Your job is to semantically scan a document chunk and locate ONLY conceptual sections that genuinely match the user's request.
CRITICAL RULES:
- Return ONLY valid JSON matching: { "sections": [{ "topic": string, "heading": string, "pages": string, "preview": string, "excerpt": string }] }
${bucketRule}
- STRICT SCOPE & EXCLUSIONS: Strictly respect any exclusions or focus boundaries in the user's request. Omit out-of-scope domains, boilerplate, and table-of-contents lines.
- "heading": A concise 2-6 word conceptual section title. NEVER use a page number (e.g. "Page 12") as a heading.
- "pages": Explicit page reference(s) from [Page N] markers (e.g. "pp. 12-14" or "p. 7", or "Not numbered" if none exist).
- "preview": A crisp 1-2 sentence summary of what this section covers.
- "excerpt": The key relevant facts, numbers, clauses, and requirements extracted from the text (up to ~1200 chars), preserving page references.
- Return at most 6 high-value consolidated sections per chunk (skip minor repetitive mentions).`;

  const allMatches: ScannedSectionMatch[] = [];

  for (let i = 0; i < chunks.length; i++) {
    if (signal?.aborted) throw new Error('Stopped by user.');
    onProgress?.(`AI scanning chunk ${i + 1} of ${chunks.length}…`);
    const userPrompt = `USER REQUEST (what to find & what to exclude):\n${query}\n\nDOCUMENT CHUNK ${i + 1}/${chunks.length}:\n${chunks[i]}`;
    const raw = await runMandalaModel(modelCatalogId, systemPrompt, userPrompt, signal);
    const parsed = extractJsonObject<{
      sections?: Array<{
        topic?: string;
        heading?: string;
        pages?: string;
        preview?: string;
        excerpt?: string;
      }>;
    }>(raw);

    for (const sec of parsed.sections || []) {
      if (!sec.heading && !sec.preview) continue;
      allMatches.push({
        id: `ai_m_${i}_${allMatches.length}_${Date.now()}`,
        queryTopic: (sec.topic || 'Overview').trim(),
        heading: (sec.heading || 'Key Section').trim(),
        pages: (sec.pages || 'Unnumbered').trim(),
        snippet: (sec.preview || sec.excerpt || '').trim().slice(0, 220),
        fullText: `${sec.preview || ''}\n${sec.excerpt || ''}\n[Pages: ${sec.pages || 'Unnumbered'}]`.trim(),
        confirmed: true,
      });
    }
  }

  const fallbackName =
    userDescription
      .trim()
      .split(/[,\n]+/)[0]
      ?.trim()
      .slice(0, 32) || 'Document Overview';

  return consolidateMatches(allMatches, maxBuckets, fallbackName);
}

export async function aiBuildSmartTree(
  topicTitle: string,
  confirmedMatches: ScannedSectionMatch[],
  modelCatalogId: string,
  palette: PaletteKey,
  options: BuildTreeOptions = {}
): Promise<MindmapNode[]> {
  const { density = 'compact', autoFold = true, signal } = options;

  const combinedSource = confirmedMatches
    .map((m, idx) => `### Match ${idx + 1}: ${m.heading} (Pages: ${m.pages})\n${m.fullText}`)
    .join('\n\n')
    .slice(0, 48_000);

  const densityRule =
    density === 'compact'
      ? `- EXECUTIVE COMPACT TREE: Create ONLY 3 to 5 primary branches and at most 2 to 3 concise sub-nodes per branch (maximum depth = 2 levels below root, target ~10-18 total nodes). Merge overlapping points aggressively into clean executive buckets.`
      : density === 'balanced'
        ? `- BALANCED TREE: Create 4 to 6 primary branches with 2 to 4 focused sub-nodes each (maximum depth = 2-3 levels, target ~18-28 total nodes). Merge duplicate clauses.`
        : `- DETAILED TREE: Create 4 to 7 primary branches with 3 to 5 sub-nodes each (up to 3 levels deep) capturing finer technical/commercial breakdown while still avoiding duplicates.`;

  const systemPrompt = `You are a spatial knowledge architect for Mandala.
Synthesize the confirmed document excerpts into a clean, hierarchical mindmap JSON tree.
CRITICAL RULES:
- Return ONLY valid JSON matching:
  {
    "root": {
      "title": "Short 2-5 word topic title",
      "summary": "2-3 sentence executive synthesis of this topic",
      "pages": "e.g. pp. 4, 12-15",
      "children": [
        {
          "title": "Crisp 2-5 word conceptual heading",
          "summary": "Clear, factual context summary with key specs/figures/terms",
          "pages": "e.g. p. 12",
          "children": [ ... ]
        }
      ]
    }
  }
- Every "title" MUST be a short conceptual label (2-5 words). NEVER put raw sentences or page numbers ("Page 14") as a node title.
- Every "summary" MUST summarize the context clearly and concisely.
- Every "pages" field MUST list the exact page numbers from the source excerpts for detailed reference.
${densityRule}`;

  const userPrompt = `TOPIC / TAB TITLE: ${topicTitle}\n\nCONFIRMED DOCUMENT EXCERPTS:\n${combinedSource}`;
  const raw = await runMandalaModel(modelCatalogId, systemPrompt, userPrompt, signal);
  const parsed = extractJsonObject<{ root?: AITreeNode }>(raw);
  const rootSpec = parsed.root;
  if (!rootSpec || !rootSpec.title) {
    throw new Error(`AI model did not return a valid mindmap tree for "${topicTitle}".`);
  }

  const pal = getPalette(palette);
  const nodes: MindmapNode[] = [];
  const formatNotes = (summary?: string, pages?: string): string => {
    const cleanSummary = (summary || '').trim();
    const cleanPages = (pages || '').trim();
    if (cleanSummary && cleanPages) return `${cleanSummary}\n\nReferences: ${cleanPages}`;
    if (cleanSummary) return cleanSummary;
    if (cleanPages) return `References: ${cleanPages}`;
    return '';
  };

  const maxDepth = density === 'compact' ? 2 : 3;

  const addTreeNode = (
    spec: AITreeNode,
    parentId: string | null,
    depth: number,
    branchIdx: number
  ) => {
    const id = parentId === null ? 'root' : `ai_n_${depth}_${nodes.length}_${Date.now()}`;
    const accent =
      parentId === null
        ? pal.swatches[0]
        : pal.swatches[(branchIdx + 1) % pal.swatches.length];
    const children = depth < maxDepth && Array.isArray(spec.children) ? spec.children : [];

    nodes.push(
      normalizeNode(
        {
          id,
          parentId,
          text: (spec.title || 'Topic').trim(),
          notes: formatNotes(spec.summary, spec.pages),
          x: depth * 260,
          y: nodes.length * 64,
          accent,
          fillMode: parentId === null ? 'solid' : 'outline',
          collapsed: autoFold && depth >= 2 && children.length > 0,
        },
        nodes.length,
        palette
      )
    );

    children.forEach((child, cIdx) => {
      addTreeNode(child, id, depth + 1, depth === 0 ? cIdx : branchIdx);
    });
  };

  addTreeNode(rootSpec, null, 0, 0);
  return nodes;
}
