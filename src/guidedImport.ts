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

interface AITreeNode {
  title: string;
  summary: string;
  pages?: string;
  children?: AITreeNode[];
}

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

function chunkDocument(text: string, maxChunkChars = 36000): string[] {
  const normalized = normalizePageMarkers(text);
  if (normalized.length <= maxChunkChars) return [normalized];
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < normalized.length) {
    let end = Math.min(cursor + maxChunkChars, normalized.length);
    if (end < normalized.length) {
      const breakAt = normalized.lastIndexOf('\n\n', end);
      if (breakAt > cursor + maxChunkChars * 0.6) end = breakAt;
    }
    chunks.push(normalized.slice(cursor, end));
    cursor = end;
  }
  return chunks;
}

async function runMandalaModel(
  modelCatalogId: string,
  systemPrompt: string,
  userPrompt: string
): Promise<string> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    throw new Error('Internet connection required for the AI model to analyze documents.');
  }
  if (!modelCatalogId) {
    throw new Error('No runnable Kosh model selected. Open 🔑 Vault → Kosh Models & Process Allocation.');
  }
  const check = yantraVault.isModelRunnable(modelCatalogId);
  if (!check.ok) {
    throw new Error(check.message || `Model "${modelCatalogId}" is not runnable. Unlock your Key Vault first.`);
  }
  const res = await yantraModelApi.generateWithMeta({
    modelCatalogId,
    systemPrompt,
    userPrompt,
  });
  return res.text;
}

export async function aiScanDocumentForTopics(
  docText: string,
  userDescription: string,
  modelCatalogId: string,
  onProgress?: (msg: string) => void
): Promise<ScannedSectionMatch[]> {
  const chunks = chunkDocument(docText);
  const query =
    userDescription.trim() ||
    'Key conceptual sections, structure, requirements, and main takeaways of this document';

  const systemPrompt = `You are an expert document analyst for Mandala, a spatial mindmapping tool.
Your job is to semantically scan a document chunk and locate conceptual sections matching the user's request.
CRITICAL RULES:
- Return ONLY valid JSON matching: { "sections": [{ "topic": string, "heading": string, "pages": string, "preview": string, "excerpt": string }] }
- "topic": Group each match under one of the user's requested themes/sections (e.g. "Commercials", "T&C", "Datacenter & Technical"). If the user gave one broad request, use clear top-level theme names.
- "heading": A concise 2-6 word conceptual section title. NEVER use a page number (e.g. "Page 12") as a heading.
- "pages": Explicit page reference(s) from [Page N] markers (e.g. "pp. 12-14" or "p. 7", or "Not numbered" if none exist).
- "preview": A crisp 1-2 sentence summary of what this section covers.
- "excerpt": The key relevant facts, numbers, clauses, and requirements extracted from the text (up to ~1200 chars), preserving page references.
- Omit irrelevant boilerplate or table-of-contents lines.`;

  const allMatches: ScannedSectionMatch[] = [];

  for (let i = 0; i < chunks.length; i++) {
    onProgress?.(`AI scanning chunk ${i + 1} of ${chunks.length}…`);
    const userPrompt = `USER REQUEST (what to find):\n${query}\n\nDOCUMENT CHUNK ${i + 1}/${chunks.length}:\n${chunks[i]}`;
    const raw = await runMandalaModel(modelCatalogId, systemPrompt, userPrompt);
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

  return allMatches;
}

export async function aiBuildSmartTree(
  topicTitle: string,
  confirmedMatches: ScannedSectionMatch[],
  modelCatalogId: string,
  palette: PaletteKey,
  autoFold = true
): Promise<MindmapNode[]> {
  const combinedSource = confirmedMatches
    .map((m, idx) => `### Match ${idx + 1}: ${m.heading} (Pages: ${m.pages})\n${m.fullText}`)
    .join('\n\n')
    .slice(0, 32000);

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
          "title": "Crisp 2-6 word conceptual heading",
          "summary": "Clear, factual context summary with key specs/figures/terms",
          "pages": "e.g. p. 12",
          "children": [ ... optional level-2 and level-3 sub-nodes ... ]
        }
      ]
    }
  }
- Every "title" MUST be a short conceptual label (2-6 words). NEVER put raw sentences or page numbers ("Page 14") as a node title.
- Every "summary" MUST summarize the context clearly and concisely.
- Every "pages" field MUST list the exact page numbers from the source excerpts for detailed reference.
- Create 3 to 7 well-structured primary branches with 2 to 5 focused sub-nodes each where supported by the text.`;

  const userPrompt = `TOPIC / TAB TITLE: ${topicTitle}\n\nCONFIRMED DOCUMENT EXCERPTS:\n${combinedSource}`;
  const raw = await runMandalaModel(modelCatalogId, systemPrompt, userPrompt);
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
    const children = Array.isArray(spec.children) ? spec.children : [];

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
