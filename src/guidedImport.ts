import { normalizeNode } from './layoutEngine';
import { getPalette } from './palettes';
import type { MindmapNode, PaletteKey } from './types';

export interface ScannedSectionMatch {
  id: string;
  queryTopic: string;
  heading: string;
  snippet: string;
  fullText: string;
  confirmed: boolean;
}

export interface KoshModelOption {
  id: string;
  label: string;
  provider: string;
}

const KOSH_MODELS_URL = 'https://project-yantra.github.io/yantra-kosh/global-models.json';
const KOSH_CACHE_KEY = 'mandala_kosh_models_v1';

export async function fetchKoshModels(): Promise<KoshModelOption[]> {
  try {
    const res = await fetch(KOSH_MODELS_URL, { cache: 'no-store' });
    if (res.ok) {
      const data = (await res.json()) as {
        models?: Array<{ id?: string; name?: string; provider?: string }>;
      };
      const list = (data.models || [])
        .filter((m) => m.id)
        .slice(0, 20)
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
    // offline fallback
  }
  try {
    const cached = localStorage.getItem(KOSH_CACHE_KEY);
    if (cached) return JSON.parse(cached) as KoshModelOption[];
  } catch {
    // ignore
  }
  return [
    { id: 'offline-deterministic', label: 'Offline Deterministic Parser (No Network)', provider: 'local' },
  ];
}

/**
 * Step 1: Scan arbitrary document text for user-specified freeform topics (no presets).
 */
export function scanDocumentForTopics(docText: string, topicQuery: string): ScannedSectionMatch[] {
  const topics = topicQuery
    .split(/[,\n]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const rawBlocks = docText
    .split(/(?=^#{1,4}\s+)|\n{2,}/m)
    .map((b) => b.trim())
    .filter((b) => b.length > 20);

  if (!topics.length) {
    return rawBlocks.slice(0, 12).map((blk, idx) => {
      const firstLine = blk.split('\n')[0].replace(/^#+\s*/, '').trim();
      return {
        id: `m_${idx}`,
        queryTopic: 'General',
        heading: firstLine.slice(0, 64) || `Section ${idx + 1}`,
        snippet: blk.slice(0, 180).replace(/\s+/g, ' '),
        fullText: blk,
        confirmed: true,
      };
    });
  }

  const matches: ScannedSectionMatch[] = [];
  for (const topic of topics) {
    const keywords = topic
      .toLowerCase()
      .split(/[\s&/+-]+/)
      .filter((w) => w.length >= 2);
    rawBlocks.forEach((blk, idx) => {
      const lower = blk.toLowerCase();
      const hits = keywords.filter((kw) => lower.includes(kw)).length;
      if (hits > 0) {
        const firstLine = blk.split('\n')[0].replace(/^#+\s*/, '').trim();
        matches.push({
          id: `m_${topic}_${idx}`,
          queryTopic: topic,
          heading: firstLine.slice(0, 64) || `${topic} — Excerpt ${idx + 1}`,
          snippet: blk.slice(0, 180).replace(/\s+/g, ' '),
          fullText: blk,
          confirmed: true,
        });
      }
    });
  }
  return matches.slice(0, 40);
}

function makeShortTitle(raw: string, maxWords = 6): string {
  const cleaned = raw
    .replace(/^#+\s*/, '')
    .replace(/^[-*•\d.)]+\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  const words = cleaned.split(' ');
  if (words.length <= maxWords) return cleaned || 'Topic';
  return `${words.slice(0, maxWords).join(' ')}…`;
}

/**
 * Step 3: Build a smart MindmapNode[] tree (short canvas titles + fuller descriptive text in node.notes).
 */
export function buildSmartTreeFromMatches(
  rootTitle: string,
  matches: ScannedSectionMatch[],
  palette: PaletteKey,
  autoFold = true
): MindmapNode[] {
  const pal = getPalette(palette);
  const nodes: MindmapNode[] = [];
  const rootId = 'root';
  nodes.push(
    normalizeNode(
      {
        id: rootId,
        parentId: null,
        text: makeShortTitle(rootTitle, 6),
        notes: `Extracted ${matches.length} confirmed section(s) for "${rootTitle}".`,
        x: 0,
        y: 0,
        accent: pal.swatches[0],
        fillMode: 'solid',
        collapsed: false,
      },
      0,
      palette
    )
  );

  matches.forEach((m, idx) => {
    const branchId = `b_${idx}_${Date.now()}`;
    const accent = pal.swatches[(idx + 1) % pal.swatches.length];
    const lines = m.fullText
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 8);

    nodes.push(
      normalizeNode(
        {
          id: branchId,
          parentId: rootId,
          text: makeShortTitle(m.heading, 6),
          notes: m.fullText,
          x: 260,
          y: (idx - matches.length / 2) * 90,
          accent,
          fillMode: 'outline',
          collapsed: autoFold && lines.length > 4,
        },
        nodes.length,
        palette
      )
    );

    const subLines = lines.slice(1, 7);
    subLines.forEach((sl, sIdx) => {
      nodes.push(
        normalizeNode(
          {
            id: `${branchId}_s_${sIdx}`,
            parentId: branchId,
            text: makeShortTitle(sl, 5),
            notes: sl,
            x: 500,
            y: (idx - matches.length / 2) * 90 + sIdx * 52,
            accent,
            fillMode: 'outline',
            collapsed: false,
          },
          nodes.length,
          palette
        )
      );
    });
  });

  return nodes;
}
