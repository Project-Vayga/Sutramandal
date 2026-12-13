import { callKoshAIModel, type VaultKeyConfig } from './aiVault';
import { normalizeNode } from './layoutEngine';
import { getPalette } from './palettes';
import type { MindmapNode, PaletteKey } from './types';

export interface ScannedSectionMatch {
  id: string;
  queryTopic: string;
  heading: string;
  pages: string;
  snippet: string;
  fullText: string;
  confirmed: boolean;
}

export interface KoshModelOption {
  id: string;
  label: string;
  provider: string;
}

interface AITreeNode {
  title: string;
  summary: string;
  pages?: string;
  children?: AITreeNode[];
}

const KOSH_MODELS_URL = 'https://project-yantra.github.io/yantra-kosh/global-models.json';
const KOSH_CACHE_KEY = 'mandala_kosh_models_v2';

const DEFAULT_KOSH_MODELS: KoshModelOption[] = [
  { id: 'google/gemini-2.5-flash', label: 'Gemini 2.5 Flash (Fast & Long Context)', provider: 'google' },
  { id: 'google/gemini-2.5-pro', label: 'Gemini 2.5 Pro (Deep Synthesis)', provider: 'google' },
  { id: 'anthropic/claude-sonnet-4', label: 'Claude Sonnet 4 (Structured Analysis)', provider: 'anthropic' },
  { id: 'openai/gpt-4o', label: 'GPT-4o (General Purpose)', provider: 'openai' },
];

export async function fetchKoshModels(): Promise<KoshModelOption[]> {
  try {
    const res = await fetch(KOSH_MODELS_URL, { cache: 'no-store' });
    if (res.ok) {
      const data = (await res.json()) as {
        models?: Array<{ id?: string; name?: string; provider?: string }>;
      };
      const list = (data.models || [])
        .filter((m) => m.id)
        .slice(0, 24)
        .map((m) => ({
          id: String(m.id),
          label: `${m.name || m.id} (${m.provider || 'Kosh'})`,
          provider: String(m.provider || 'kosh'),
        }));
      if (list.length) {
        try {
          localStorage.setItem(KOSH_CACHE_KEY, JSON.stringify(list));
        } catch {
          // ignore
        }
        return list;
      }
    }
  } catch {
    // ignore fetch error; fall back to cached or default Kosh list
  }
  try {
    const cached = localStorage.getItem(KOSH_CACHE_KEY);
    if (cached) {
      const parsed = JSON.parse(cached) as KoshModelOption[];
      if (parsed.length) return parsed;
    }
  } catch {
    // ignore
  }
  return DEFAULT_KOSH_MODELS;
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

/**
 * Normalizes common PDF/document page markers into consistent [Page N] tags
 * so the AI model can cite accurate page numbers without using "Page N" as a node title.
 */
function normalizePageMarkers(rawText: string): string {
  return rawText
    .replace(/^#{1,4}\s*Page\s+(\d+)\b.*$/gim, '\n[Page $1]\n')
    .replace(/^---+\s*Page\s+(\d+)\s*---+$/gim, '\n[Page $1]\n')
    .replace(/\f/g, '\n[Page Break]\n');
}

function chunkDocument(text: string, maxChunkChars = 28000, maxChunks = 6): string[] {
  const normalized = normalizePageMarkers(text);
  if (normalized.length <= maxChunkChars) return [normalized];
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < normalized.length && chunks.length < maxChunks) {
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

/**
 * Pass 1 (Online AI Only): Semantically scan the document for user-described sections.
 */
export async function aiScanDocumentForTopics(
  docText: string,
  userDescription: string,
  modelId: string,
  vault: VaultKeyConfig,
  onProgress?: (msg: string) => void
): Promise<ScannedSectionMatch[]> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    throw new Error('Internet connection required for the AI model to analyze documents.');
  }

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
    const userPrompt = `USER REQUEST (what to find):
${query}

DOCUMENT CHUNK ${i + 1}/${chunks.length}:
${chunks[i]}`;
    const raw = await callKoshAIModel(vault, modelId, systemPrompt, userPrompt);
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
        fullText: `${sec.preview || ''}
${sec.excerpt || ''}
[Pages: ${sec.pages || 'Unnumbered'}]`.trim(),
        confirmed: true,
      });
    }
  }

  return allMatches;
}

/**
 * Pass 2 (Online AI Only): Build a smart conceptual MindmapNode[] tree from confirmed sections.
 * Canvas node text = short 2-6 word conceptual title.
 * On-demand node description (notes) = context-based summary + explicit page number references.
 */
export async function aiBuildSmartTree(
  topicTitle: string,
  confirmedMatches: ScannedSectionMatch[],
  modelId: string,
  vault: VaultKeyConfig,
  palette: PaletteKey,
  autoFold = true
): Promise<MindmapNode[]> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    throw new Error('Internet connection required for the AI model to analyze documents.');
  }

  const combinedSource = confirmedMatches
    .map(
      (m, idx) =>
        `### Match ${idx + 1}: ${m.heading} (Pages: ${m.pages})
${m.fullText}`
    )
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

  const userPrompt = `TOPIC / TAB TITLE: ${topicTitle}

CONFIRMED DOCUMENT EXCERPTS:
${combinedSource}`;
  const raw = await callKoshAIModel(vault, modelId, systemPrompt, userPrompt);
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
    if (cleanSummary && cleanPages) return `${cleanSummary}

References: ${cleanPages}`;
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
