import {
  normalizeSketch,
  normalizeSticky,
  parseSketchStrokes,
  serializeSketchStrokes,
  type YantraSketchCard,
  type YantraStickyNote,
} from '@project-yantra/yantra-sdk';
import { normalizeNode } from './layoutEngine';
import { getPalette, PALETTES } from './palettes';
import type { LayoutMode, MindmapNode, MindmapState, PaletteKey } from './types';

export function escapeXML(str: unknown): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function unescapeXML(str: unknown): string {
  return String(str ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function serializeMindmapToMM(state: MindmapState): string {
  const nodesArray = state.nodes;
  const root = nodesArray.find((n) => !n.parentId) || nodesArray[0];
  if (!root) return '<?xml version="1.0" encoding="UTF-8"?><map version="1.0.1"></map>';

  const buildMMNode = (node: MindmapNode): string => {
    const children = nodesArray.filter((n) => n.parentId === node.id);
    const posAttr = node.parentId ? ` POSITION="${node.x >= 0 ? 'right' : 'left'}"` : '';
    const attrs = [
      `ID="${escapeXML(node.id)}"`,
      `TEXT="${escapeXML(node.text)}"`,
      `COLOR="${escapeXML(node.accent)}"`,
      `FOLDED="${node.collapsed ? 'true' : 'false'}"`,
      `SM_X="${Math.round(node.x)}"`,
      `SM_Y="${Math.round(node.y)}"`,
      `SM_FILL="${escapeXML(node.fillMode)}"`,
      `SM_SIZE="${node.fontSize}"`,
      `SM_BOLD="${node.bold}"`,
      `SM_ITALIC="${node.italic}"`,
      `SM_UNDERLINE="${node.underline}"`,
      `SM_ALIGN="${node.textAlign}"`,
      `SM_VALIGN="${node.verticalAlign}"`,
      `SM_WRAP="${node.wrap}"`,
      `SM_MAXW="${node.maxWidth}"`,
      `SM_NOTES="${escapeXML(node.notes || '')}"`,
    ].join(' ');

    const fontTag = `<font NAME="EB Garamond" SIZE="${node.fontSize}" BOLD="${node.bold}" ITALIC="${node.italic}"/>`;
    const noteTag = node.notes
      ? `\n<richcontent TYPE="NOTE"><html><body><p>${escapeXML(node.notes)}</p></body></html></richcontent>`
      : '';

    if (!children.length) return `<node ${attrs}${posAttr}>${fontTag}${noteTag}</node>`;
    return `<node ${attrs}${posAttr}>\n${fontTag}${noteTag}\n${children.map(buildMMNode).join('\n')}\n</node>`;
  };

  const stickyTags = (state.stickies || [])
    .map(
      (st) =>
        `<sm_sticky ID="${escapeXML(st.id)}" TEXT="${escapeXML(st.text)}" X="${Math.round(st.x)}" Y="${Math.round(st.y)}" COLOR="${escapeXML(st.accent)}" SIZE="${st.fontSize}" BOLD="${st.bold}" ITALIC="${st.italic}" UNDERLINE="${st.underline}" ALIGN="${st.textAlign}" VALIGN="${st.verticalAlign}" MAXW="${st.maxWidth}" />`
    )
    .join('\n');

  const sketchTags = (state.sketches || [])
    .map(
      (sk) =>
        `<sm_sketch ID="${escapeXML(sk.id)}" CAPTION="${escapeXML(sk.caption || '')}" X="${Math.round(sk.x)}" Y="${Math.round(sk.y)}" W="${sk.w}" H="${sk.h}" COLOR="${escapeXML(sk.accent)}" STROKES="${escapeXML(serializeSketchStrokes(sk.strokes))}" />`
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>\n<map version="1.0.1" SM_PALETTE="${state.palette}" SM_LAYOUT="${state.layoutMode}" SM_TITLE="${escapeXML(state.mapTitle)}" SM_SUBTITLE="${escapeXML(state.mapSubtitle)}">\n${buildMMNode(root)}\n${stickyTags}\n${sketchTags}\n</map>`;
}

export interface ParsedMindmap {
  nodes: MindmapNode[];
  stickies: YantraStickyNote[];
  sketches: YantraSketchCard[];
  mapTitle: string;
  mapSubtitle: string;
  layoutMode?: LayoutMode;
  palette?: PaletteKey;
  hasManualCoords: boolean;
}

export function parseMMString(xmlString: string, fallbackPalette: PaletteKey = 'sutra'): ParsedMindmap | null {
  const parser = new DOMParser();
  const xmlDoc = parser.parseFromString(xmlString, 'text/xml');
  const mapEl = xmlDoc.querySelector('map');

  const savedPal = mapEl?.getAttribute('SM_PALETTE') || mapEl?.getAttribute('SUTRA_PALETTE') || undefined;
  const resolvedPalette: PaletteKey =
    savedPal && savedPal in PALETTES ? (savedPal as PaletteKey) : fallbackPalette;

  const savedLayout = mapEl?.getAttribute('SM_LAYOUT') as LayoutMode | null;
  const savedTitle = mapEl?.getAttribute('SM_TITLE');
  const savedSub = mapEl?.getAttribute('SM_SUBTITLE');

  const rootElem = xmlDoc.querySelector('map > node') || xmlDoc.querySelector('body > outline');
  if (!rootElem) return null;

  const imported: MindmapNode[] = [];
  let hasManualCoords = false;
  const pal = getPalette(resolvedPalette);

  const traverse = (elem: Element, parentId: string | null, depth: number, index: number): void => {
    const id = elem.getAttribute('ID') || (parentId ? `n_${Math.random().toString(36).slice(2, 8)}` : 'root');
    const text = unescapeXML(elem.getAttribute('TEXT') || elem.getAttribute('text') || 'Node');
    const fontEl = elem.querySelector(':scope > font');
    const richNoteEl = elem.querySelector(':scope > richcontent[TYPE="NOTE"] p');

    const sx = elem.getAttribute('SM_X') ?? elem.getAttribute('SUTRA_X');
    const sy = elem.getAttribute('SM_Y') ?? elem.getAttribute('SUTRA_Y');
    if (sx !== null && sy !== null) hasManualCoords = true;

    const fillRaw = elem.getAttribute('SM_FILL') || elem.getAttribute('SUTRA_FILL');
    const nodeObj = normalizeNode(
      {
        id,
        parentId,
        text,
        x: sx !== null ? Number(sx) : depth * 250,
        y: sy !== null ? Number(sy) : index * 80,
        accent: elem.getAttribute('COLOR') || pal.swatches[depth % pal.swatches.length],
        fillMode: fillRaw === 'solid' || fillRaw === 'outline' ? fillRaw : parentId ? 'outline' : 'solid',
        fontSize: Number(
          elem.getAttribute('SM_SIZE') ||
            elem.getAttribute('SUTRA_SIZE') ||
            fontEl?.getAttribute('SIZE') ||
            (parentId ? 16 : 20)
        ),
        bold:
          (elem.getAttribute('SM_BOLD') || elem.getAttribute('SUTRA_BOLD') || fontEl?.getAttribute('BOLD')) ===
            'true' || !parentId,
        italic:
          (elem.getAttribute('SM_ITALIC') || elem.getAttribute('SUTRA_ITALIC') || fontEl?.getAttribute('ITALIC')) ===
          'true',
        underline: (elem.getAttribute('SM_UNDERLINE') || elem.getAttribute('SUTRA_UNDERLINE')) === 'true',
        textAlign: (elem.getAttribute('SM_ALIGN') || elem.getAttribute('SUTRA_ALIGN') || 'center') as MindmapNode['textAlign'],
        verticalAlign: (elem.getAttribute('SM_VALIGN') || elem.getAttribute('SUTRA_VALIGN') || 'middle') as MindmapNode['verticalAlign'],
        wrap: (elem.getAttribute('SM_WRAP') ?? elem.getAttribute('SUTRA_WRAP')) !== 'false',
        maxWidth: Number(elem.getAttribute('SM_MAXW') || elem.getAttribute('SUTRA_MAXW') || 220),
        notes: unescapeXML(
          elem.getAttribute('SM_NOTES') || elem.getAttribute('SUTRA_NOTES') || richNoteEl?.textContent || ''
        ),
        collapsed: elem.getAttribute('FOLDED') === 'true',
      },
      imported.length,
      resolvedPalette
    );

    imported.push(nodeObj);
    const childSelector = elem.tagName.toLowerCase() === 'outline' ? ':scope > outline' : ':scope > node';
    Array.from(elem.querySelectorAll(childSelector)).forEach((ch, idx) => traverse(ch, id, depth + 1, idx - 1));
  };

  traverse(rootElem, null, 0, 0);

  const stickies: YantraStickyNote[] = Array.from(xmlDoc.querySelectorAll('map > sm_sticky')).map((el, idx) =>
    normalizeSticky(
      {
        id: el.getAttribute('ID') || `sticky_${idx}`,
        text: unescapeXML(el.getAttribute('TEXT') || 'Note'),
        x: Number(el.getAttribute('X') || -200),
        y: Number(el.getAttribute('Y') || -120),
        accent: el.getAttribute('COLOR') || '#D49B35',
        fontSize: Number(el.getAttribute('SIZE') || 14),
        bold: el.getAttribute('BOLD') === 'true',
        italic: el.getAttribute('ITALIC') === 'true',
        underline: el.getAttribute('UNDERLINE') === 'true',
        textAlign: (el.getAttribute('ALIGN') || 'left') as YantraStickyNote['textAlign'],
        verticalAlign: (el.getAttribute('VALIGN') || 'top') as YantraStickyNote['verticalAlign'],
        maxWidth: Number(el.getAttribute('MAXW') || 210),
      },
      idx
    )
  );

  const sketches: YantraSketchCard[] = Array.from(xmlDoc.querySelectorAll('map > sm_sketch')).map((el, idx) =>
    normalizeSketch(
      {
        id: el.getAttribute('ID') || `sketch_${idx}`,
        caption: unescapeXML(el.getAttribute('CAPTION') || ''),
        x: Number(el.getAttribute('X') || -200),
        y: Number(el.getAttribute('Y') || 140),
        w: Number(el.getAttribute('W') || 240),
        h: Number(el.getAttribute('H') || 150),
        accent: el.getAttribute('COLOR') || '#1C1E21',
        strokes: parseSketchStrokes(unescapeXML(el.getAttribute('STROKES') || '[]')),
      },
      idx
    )
  );

  if (!imported.length) return null;
  return {
    nodes: imported,
    stickies,
    sketches,
    mapTitle: unescapeXML(savedTitle || imported[0].text || 'Untitled Mindmap'),
    mapSubtitle: savedSub !== null && savedSub !== undefined ? unescapeXML(savedSub) : 'Spatial Overview & Key Relationships',
    layoutMode: savedLayout || undefined,
    palette: savedPal && savedPal in PALETTES ? (savedPal as PaletteKey) : undefined,
    hasManualCoords,
  };
}
