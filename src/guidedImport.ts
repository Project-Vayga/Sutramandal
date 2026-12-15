import { normalizeNode } from './layoutEngine';
import { getPalette } from './palettes';
import type { MindmapNode, PaletteKey } from './types';
import { loadMandalaProcessingGoal, runMandalaSynthesize, yantraVault } from './yantraClient';

export interface ScannedSectionMatch {
  id: string;
  queryTopic: string;
  heading: string;
  pages: string;
  snippet: string;
  fullText: string;
  confirmed: boolean;
}

export type TreeMaxDepth = 2 | 3 | 4;
export type TreeBranchWidth = 'focused' | 'standard' | 'broad';

export interface ScanOptions {
  maxBuckets?: number; // 1, 2, 3, or 4 consolidated maps/buckets
  signal?: AbortSignal;
  onProgress?: (msg: string) => void;
}

export interface BuildTreeOptions {
  maxDepth?: TreeMaxDepth;
  branchWidth?: TreeBranchWidth;
  autoFold?: boolean;
  siblingMapTitles?: string[];
  excludedBranchTitles?: string[];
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
    const res = await runMandalaSynthesize({
      preferredModelId: modelCatalogId,
      systemPrompt,
      userContent: userPrompt,
      goal: loadMandalaProcessingGoal(),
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
 * Merges near-identical sections discovered across different chunks of a long document
 * so the same subsystem is not duplicated across multiple maps.
 */
export function deduplicateMatches(matches: ScannedSectionMatch[]): ScannedSectionMatch[] {
  const merged: ScannedSectionMatch[] = [];
  const tokenSets: Array<Set<string>> = [];

  const tokenize = (s: string): Set<string> =>
    new Set(
      s
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .split(' ')
        .filter((w) => w.length > 2 && !['and', 'the', 'for', 'with', 'system', 'systems'].includes(w))
    );

  for (const m of matches) {
    const tokens = tokenize(m.heading);
    let dupIdx = -1;
    if (tokens.size >= 2) {
      for (let i = 0; i < tokenSets.length; i++) {
        const existing = tokenSets[i];
        let common = 0;
        for (const t of tokens) {
          if (existing.has(t)) common += 1;
        }
        const union = new Set([...tokens, ...existing]).size;
        if (union > 0 && common / union >= 0.65) {
          dupIdx = i;
          break;
        }
      }
    }

    if (dupIdx !== -1) {
      const target = merged[dupIdx];
      const combinedPages =
        target.pages === m.pages || m.pages === 'Unnumbered'
          ? target.pages
          : target.pages === 'Unnumbered'
            ? m.pages
            : `${target.pages}, ${m.pages}`;
      merged[dupIdx] = {
        ...target,
        pages: combinedPages,
        fullText: `${target.fullText}\n${m.fullText}`.slice(0, 3200),
      };
    } else {
      merged.push({ ...m });
      tokenSets.push(tokens);
    }
  }

  return merged;
}

/**
 * Consolidates overlapping topic bucket labels when there are MORE topics than maxBuckets.
 */
export function consolidateMatches(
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

/**
 * Partitions confirmed sections into `targetMapCount` mutually exclusive themes
 * when the user requests 2-4 maps, ensuring each section goes into AT MOST ONE map
 * with a distinct theme title and zero duplicate nodes across tabs.
 */
export async function aiPartitionMatchesIntoThemes(
  matches: ScannedSectionMatch[],
  targetMapCount: number,
  modelCatalogId: string,
  fallbackBaseTitle: string,
  signal?: AbortSignal
): Promise<ScannedSectionMatch[]> {
  const deduped = deduplicateMatches(matches);
  if (targetMapCount <= 1 || deduped.length <= 1) {
    return consolidateMatches(deduped, 1, fallbackBaseTitle);
  }

  const effectiveCount = Math.min(targetMapCount, deduped.length);
  const existingTopics = new Set(deduped.map((m) => m.queryTopic.trim().toLowerCase()));

  if (existingTopics.size >= effectiveCount) {
    return consolidateMatches(deduped, effectiveCount, fallbackBaseTitle);
  }

  const catalogLines = deduped
    .map((m, idx) => `${idx}: "${m.heading}" (${m.pages}) — ${m.snippet}`)
    .join('\n');

  const systemPrompt = `You are a knowledge architect partitioning document sections into ${effectiveCount} mutually exclusive mindmaps.
CRITICAL RULES:
- Return ONLY valid JSON matching: { "themes": [{ "title": "Distinct 2-4 word theme title", "indices": [0, 1, ...] }] }
- Create EXACTLY ${effectiveCount} distinct themes with clear, non-overlapping titles.
- Assign EVERY section index (0 to ${deduped.length - 1}) to AT MOST ONE theme so NO section or node is duplicated across maps.
- Group by distinct functional domain (e.g., Physical & Electrical Infrastructure vs. Cooling, BMS & Operations/SLAs).`;

  const userPrompt = `BASE TOPIC: ${fallbackBaseTitle}\n\nSECTIONS TO PARTITION INTO ${effectiveCount} DISTINCT MAPS:\n${catalogLines}`;

  try {
    const raw = await runMandalaModel(modelCatalogId, systemPrompt, userPrompt, signal);
    const parsed = extractJsonObject<{
      themes?: Array<{ title?: string; indices?: number[] }>;
    }>(raw);

    const themes = (parsed.themes || []).filter((t) => t.title && Array.isArray(t.indices));
    if (themes.length >= 2) {
      const assignedTopicByIndex = new Map<number, string>();
      const usedTitles = new Set<string>();

      themes.slice(0, effectiveCount).forEach((t, tIdx) => {
        let cleanTitle = (t.title || `${fallbackBaseTitle} Part ${tIdx + 1}`).trim();
        if (usedTitles.has(cleanTitle.toLowerCase())) {
          cleanTitle = `${cleanTitle} (${tIdx + 1})`;
        }
        usedTitles.add(cleanTitle.toLowerCase());

        for (const idx of t.indices || []) {
          if (
            typeof idx === 'number' &&
            idx >= 0 &&
            idx < deduped.length &&
            !assignedTopicByIndex.has(idx)
          ) {
            assignedTopicByIndex.set(idx, cleanTitle);
          }
        }
      });

      const themeTitles = Array.from(usedTitles);
      return deduped.map((m, idx) => {
        const assigned = assignedTopicByIndex.get(idx);
        if (assigned) return { ...m, queryTopic: assigned };
        const fallbackTitle =
          themes[idx % Math.min(themes.length, effectiveCount)]?.title?.trim() ||
          themeTitles[0] ||
          `${fallbackBaseTitle} Part 1`;
        return { ...m, queryTopic: fallbackTitle };
      });
    }
  } catch (err) {
    if (signal?.aborted) throw err;
  }

  const chunkSize = Math.ceil(deduped.length / effectiveCount);
  return deduped.map((m, idx) => {
    const bucketIdx = Math.min(effectiveCount - 1, Math.floor(idx / chunkSize));
    return {
      ...m,
      queryTopic: `${fallbackBaseTitle} — Part ${bucketIdx + 1}`,
    };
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
      : `- Group matches into ${maxBuckets} distinct, non-overlapping "topic" themes (each with a unique 2-4 word theme name) so related clauses stay together without creating more than ${maxBuckets} themes.`;

  const systemPrompt = `You are an expert document analyst for Mandala, a spatial mindmapping tool.
Your job is to semantically scan a document chunk and locate ONLY conceptual sections that genuinely match the user's request.
CRITICAL RULES:
- Return ONLY valid JSON matching: { "sections": [{ "topic": string, "heading": string, "pages": string, "preview": string, "excerpt": string }] }
${bucketRule}
- STRICT SCOPE & EXCLUSIONS: Strictly respect any exclusions or focus boundaries in the user's request. Omit out-of-scope domains, boilerplate, and table-of-contents lines.
- "heading": A concise 2-6 word conceptual section title. NEVER use a page number (e.g. "Page 12") as a heading.
- "pages": Explicit page reference(s) from [Page N] markers (e.g. "pp. 12-14" or "p. 7", or "Not numbered" if none exist).
- "preview": A crisp 1-2 sentence summary of what this section covers.
- "excerpt": The key relevant facts, numbers, clauses, specs, capacities, SLAs, and requirements extracted from the text (up to ~1600 chars), preserving exact page references so Pass 2 can build multi-level detail.
- Return up to 8 high-value consolidated sections per chunk (skip minor repetitive mentions).`;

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

  return consolidateMatches(deduplicateMatches(allMatches), maxBuckets, fallbackName);
}

export async function aiBuildSmartTree(
  topicTitle: string,
  confirmedMatches: ScannedSectionMatch[],
  modelCatalogId: string,
  palette: PaletteKey,
  options: BuildTreeOptions = {}
): Promise<MindmapNode[]> {
  const {
    maxDepth = 3,
    branchWidth = 'standard',
    autoFold = true,
    siblingMapTitles = [],
    excludedBranchTitles = [],
    signal,
  } = options;

  const combinedSource = confirmedMatches
    .map((m, idx) => `### Match ${idx + 1}: ${m.heading} (Pages: ${m.pages})\n${m.fullText}`)
    .join('\n\n')
    .slice(0, 90_000);

  const widthInstruction =
    branchWidth === 'focused'
      ? '3 to 4 primary Level-1 branches'
      : branchWidth === 'broad'
        ? '6 to 8 primary Level-1 branches'
        : '4 to 6 primary Level-1 branches';

  const depthInstruction =
    maxDepth === 2
      ? `- TARGET DEPTH = 2 LEVELS BELOW ROOT:
  • Level 1: ${widthInstruction}
  • Level 2: 2 to 4 concise sub-topics under each Level-1 branch
  • Stop at Level 2 (do not create Level 3).`
      : maxDepth === 4
        ? `- TARGET DEPTH = 4 LEVELS BELOW ROOT (DEEP TECHNICAL BREAKDOWN):
  • Level 1: ${widthInstruction} (major domains)
  • Level 2: 2 to 4 subsystems / categories under each Level-1 branch
  • Level 3: 2 to 3 concrete technical requirements, clauses, or specifications under each Level-2 node
  • Level 4: Specific parameters, thresholds, ratings, or deliverables where the document provides concrete detail.
  • IMPORTANT: Do NOT produce a flat 1- or 2-level map. Populate Levels 2, 3, and 4 wherever supported by the excerpts.`
        : `- TARGET DEPTH = 3 LEVELS BELOW ROOT (STANDARD ENTERPRISE DEPTH):
  • Level 1: ${widthInstruction} (major domains)
  • Level 2: 2 to 4 sub-areas / subsystems under each Level-1 branch
  • Level 3: 2 to 3 specific requirements, capacities, specs, clauses, or deliverables under each Level-2 node
  • IMPORTANT: Do NOT stop at Level 1 or Level 2 alone—actively populate Level 3 leaf details wherever supported by the excerpts.`;

  const exclusivityLines: string[] = [];
  if (siblingMapTitles.length > 0) {
    exclusivityLines.push(
      `- SIBLING MAPS IN THIS WORKBOOK: ${siblingMapTitles.join(', ')}. Keep THIS map strictly focused on "${topicTitle}" and do NOT bleed into sibling map themes.`
    );
  }
  if (excludedBranchTitles.length > 0) {
    exclusivityLines.push(
      `- ALREADY COVERED IN SIBLING MAPS (DO NOT REPEAT THESE BRANCHES OR SUB-TOPICS): ${excludedBranchTitles.slice(0, 40).join(', ')}.`
    );
  }

  const systemPrompt = `You are a spatial knowledge architect for Mandala.
Synthesize the confirmed document excerpts into a clean, rich, multi-level hierarchical mindmap JSON tree.
CRITICAL RULES:
- Return ONLY valid JSON matching:
  {
    "root": {
      "title": "Short 2-5 word topic title",
      "summary": "2-3 sentence executive synthesis of this topic",
      "pages": "e.g. pp. 4, 12-15",
      "children": [
        {
          "title": "Crisp 2-5 word Level-1 branch",
          "summary": "Clear context summary",
          "pages": "e.g. pp. 12-18",
          "children": [
            {
              "title": "Crisp 2-5 word Level-2 sub-area",
              "summary": "Specific specs, figures, or terms",
              "pages": "e.g. p. 14",
              "children": [ ... Level-3 / Level-4 children as requested ... ]
            }
          ]
        }
      ]
    }
  }
- Every "title" MUST be a short conceptual label (2-5 words). NEVER put raw sentences or page numbers ("Page 14") as a node title.
- Every "summary" MUST capture concrete facts, numbers, capacities, SLAs, or clauses from the excerpts.
- Every "pages" field MUST list the exact page numbers from the source excerpts for detailed reference.
${exclusivityLines.join('\n')}
${depthInstruction}`;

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
          collapsed: autoFold && depth >= 3 && children.length > 0,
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
