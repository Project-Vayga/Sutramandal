import { getPalette } from './palettes';
import type { LayoutMode, MindmapNode, PaletteKey } from './types';

export const INTERNAL_PAD = 9.6;

export interface WrappedLine {
  text: string;
  width: number;
  words: string[];
}

export interface NodeLayoutMetrics {
  w: number;
  h: number;
  lines: WrappedLine[];
  lineHeight: number;
  totalTextH: number;
  maxLineW: number;
  dotAllowance: number;
}

export function normalizeNode(
  n: Partial<MindmapNode>,
  idx = 0,
  paletteKey: PaletteKey = 'sutra'
): MindmapNode {
  const pal = getPalette(paletteKey);
  const isRoot = (n.parentId ?? null) === null;
  return {
    id: n.id || `n_${Date.now()}_${idx}`,
    parentId: n.parentId ?? null,
    text: n.text || 'Untitled Topic',
    x: typeof n.x === 'number' ? n.x : 0,
    y: typeof n.y === 'number' ? n.y : 0,
    accent: n.accent || pal.swatches[idx % pal.swatches.length],
    fillMode: n.fillMode || (isRoot ? 'solid' : 'outline'),
    fontSize: Number(n.fontSize) || (isRoot ? 20 : 16),
    bold: Boolean(n.bold ?? isRoot),
    italic: Boolean(n.italic ?? false),
    underline: Boolean(n.underline ?? false),
    textAlign: n.textAlign || 'center',
    verticalAlign: n.verticalAlign || 'middle',
    wrap: n.wrap !== undefined ? Boolean(n.wrap) : true,
    maxWidth: Number(n.maxWidth) || 220,
    notes: n.notes || '',
    collapsed: Boolean(n.collapsed ?? false),
  };
}

export function createDefaultNodes(paletteKey: PaletteKey = 'sutra'): MindmapNode[] {
  const pal = getPalette(paletteKey);
  return [
    normalizeNode({ id: 'root', parentId: null, text: 'Central Topic', x: 0, y: 0, accent: pal.rootFill, fillMode: 'solid', fontSize: 21, bold: true }, 0, paletteKey),
    normalizeNode({ id: 'n1', parentId: 'root', text: 'Core Idea 1', x: 260, y: -100, accent: pal.swatches[1] || pal.coral }, 1, paletteKey),
    normalizeNode({ id: 'n2', parentId: 'root', text: 'Core Idea 2', x: 260, y: 0, accent: pal.swatches[0] || pal.teal }, 2, paletteKey),
    normalizeNode({ id: 'n3', parentId: 'root', text: 'Core Idea 3', x: 260, y: 100, accent: pal.swatches[2] || pal.amber }, 3, paletteKey),
  ];
}

export function getNodeFontString(node: MindmapNode, paletteKey: PaletteKey): string {
  const isRoot = !node.parentId;
  const style = node.italic ? 'italic ' : '';
  const weight = node.bold ? (isRoot ? '900 ' : '700 ') : '400 ';
  const size = `${node.fontSize || (isRoot ? 20 : 16)}px `;
  const pal = getPalette(paletteKey);
  return `${style}${weight}${size}${pal.nodeFont}`;
}

export function computeNodeLayout(
  ctx: CanvasRenderingContext2D,
  node: MindmapNode,
  paletteKey: PaletteKey
): NodeLayoutMetrics {
  ctx.save();
  ctx.font = getNodeFontString(node, paletteKey);

  const rawText = (node.text || 'Untitled').trim();
  const paragraphs = rawText.split('\n');
  const allWords = rawText.split(/\s+/).filter(Boolean);
  const shouldWrap = node.wrap !== false && (allWords.length >= 2 || paragraphs.length > 1);
  const maxTextWidth = shouldWrap ? node.maxWidth || 210 : 9999;

  const lines: WrappedLine[] = [];
  for (const para of paragraphs) {
    const words = para.split(/\s+/).filter(Boolean);
    if (!words.length) {
      lines.push({ text: '', width: 0, words: [] });
      continue;
    }
    let currentLine = words[0];
    let currentWords = [words[0]];

    for (let i = 1; i < words.length; i++) {
      const word = words[i];
      const candidate = `${currentLine} ${word}`;
      if (shouldWrap && ctx.measureText(candidate).width > maxTextWidth) {
        lines.push({ text: currentLine, width: ctx.measureText(currentLine).width, words: currentWords });
        currentLine = word;
        currentWords = [word];
      } else {
        currentLine = candidate;
        currentWords.push(word);
      }
    }
    lines.push({ text: currentLine, width: ctx.measureText(currentLine).width, words: currentWords });
  }

  const lineHeight = Math.round((node.fontSize || 16) * 1.35);
  const maxLineW = lines.reduce((m, l) => Math.max(m, l.width), 0);
  const dotAllowance = 18;
  const contentW = Math.max(maxLineW, 64);
  const totalTextH = lines.length * lineHeight;

  const w = Math.max(contentW + INTERNAL_PAD * 2 + dotAllowance, 108);
  const h = Math.max(totalTextH + INTERNAL_PAD * 2, node.parentId ? 40 : 48);

  ctx.restore();
  return { w, h, lines, lineHeight, totalTextH, maxLineW, dotAllowance };
}

export function isNodeVisible(nodes: MindmapNode[], node: MindmapNode): boolean {
  let curr: MindmapNode | undefined = node;
  while (curr && curr.parentId) {
    const parent = nodes.find((n) => n.id === curr?.parentId);
    if (!parent) break;
    if (parent.collapsed) return false;
    curr = parent;
  }
  return true;
}

export function getDescendantNodes(nodes: MindmapNode[], rootNodeId: string): MindmapNode[] {
  const descendants: MindmapNode[] = [];
  const queue = [rootNodeId];
  while (queue.length) {
    const pid = queue.shift()!;
    for (const n of nodes) {
      if (n.parentId === pid) {
        descendants.push(n);
        queue.push(n.id);
      }
    }
  }
  return descendants;
}

export function isDescendantOf(nodes: MindmapNode[], candidateId: string, ancestorId: string): boolean {
  let curr = nodes.find((n) => n.id === candidateId);
  while (curr && curr.parentId) {
    if (curr.parentId === ancestorId) return true;
    curr = nodes.find((n) => n.id === curr?.parentId);
  }
  return false;
}

export function applyAutoLayout(
  ctx: CanvasRenderingContext2D,
  nodes: MindmapNode[],
  paletteKey: PaletteKey,
  mode: LayoutMode = 'radial'
): void {
  const root = nodes.find((n) => !n.parentId) || nodes[0];
  if (!root) return;
  root.x = 0;
  root.y = 0;

  const V_GAP = 22;
  const H_GAP = 64;

  const getVisibleChildren = (nodeId: string): MindmapNode[] => {
    const node = nodes.find((n) => n.id === nodeId);
    if (!node || node.collapsed) return [];
    return nodes.filter((n) => n.parentId === nodeId);
  };

  if (mode === 'top-down') {
    const widthMemo = new Map<string, number>();
    const measureW = (nodeId: string): number => {
      const node = nodes.find((n) => n.id === nodeId)!;
      const own = computeNodeLayout(ctx, node, paletteKey);
      const kids = getVisibleChildren(nodeId);
      if (!kids.length) {
        widthMemo.set(nodeId, own.w);
        return own.w;
      }
      const kidsW = kids.reduce((s, c) => s + measureW(c.id), 0) + (kids.length - 1) * 24;
      const total = Math.max(own.w, kidsW);
      widthMemo.set(nodeId, total);
      return total;
    };

    const placeTopDown = (nodeId: string, centerX: number, topY: number): void => {
      const node = nodes.find((n) => n.id === nodeId)!;
      const own = computeNodeLayout(ctx, node, paletteKey);
      node.x = centerX;
      node.y = topY + own.h / 2;
      const kids = getVisibleChildren(nodeId);
      if (!kids.length) return;
      const totalW = kids.reduce((s, c) => s + (widthMemo.get(c.id) || 120), 0) + (kids.length - 1) * 24;
      let cursorX = centerX - totalW / 2;
      const nextY = topY + own.h + 62;
      for (const c of kids) {
        const cw = widthMemo.get(c.id) || 120;
        placeTopDown(c.id, cursorX + cw / 2, nextY);
        cursorX += cw + 24;
      }
    };

    measureW(root.id);
    placeTopDown(root.id, 0, -40);
    return;
  }

  const heightMemo = new Map<string, number>();
  const measureH = (nodeId: string): number => {
    const node = nodes.find((n) => n.id === nodeId)!;
    const own = computeNodeLayout(ctx, node, paletteKey);
    const kids = getVisibleChildren(nodeId);
    if (!kids.length) {
      heightMemo.set(nodeId, own.h);
      return own.h;
    }
    const kidsH = kids.reduce((s, c) => s + measureH(c.id), 0) + (kids.length - 1) * V_GAP;
    const total = Math.max(own.h, kidsH);
    heightMemo.set(nodeId, total);
    return total;
  };

  const placeHoriz = (nodeId: string, anchorX: number, centerY: number, dir: 1 | -1): void => {
    const node = nodes.find((n) => n.id === nodeId)!;
    const own = computeNodeLayout(ctx, node, paletteKey);
    node.x = anchorX + dir * (H_GAP + own.w / 2);
    node.y = centerY;
    const kids = getVisibleChildren(nodeId);
    if (!kids.length) return;
    const totalH = kids.reduce((s, c) => s + (heightMemo.get(c.id) || 48), 0) + (kids.length - 1) * V_GAP;
    let cursorY = centerY - totalH / 2;
    const nextAnchorX = node.x + dir * (own.w / 2);
    for (const c of kids) {
      const ch = heightMemo.get(c.id) || 48;
      placeHoriz(c.id, nextAnchorX, cursorY + ch / 2, dir);
      cursorY += ch + V_GAP;
    }
  };

  const topBranches = getVisibleChildren(root.id);
  if (!topBranches.length) return;
  topBranches.forEach((b) => measureH(b.id));
  const rootOwn = computeNodeLayout(ctx, root, paletteKey);

  if (mode === 'right-tree') {
    const totalH = topBranches.reduce((s, b) => s + (heightMemo.get(b.id) || 48), 0) + (topBranches.length - 1) * (V_GAP + 8);
    let cursorY = -totalH / 2;
    for (const b of topBranches) {
      const bh = heightMemo.get(b.id) || 48;
      placeHoriz(b.id, rootOwn.w / 2, cursorY + bh / 2, 1);
      cursorY += bh + V_GAP + 8;
    }
    return;
  }

  const rightBranches: Array<{ node: MindmapNode; height: number }> = [];
  const leftBranches: Array<{ node: MindmapNode; height: number }> = [];
  let rightTotal = 0;
  let leftTotal = 0;

  for (const b of topBranches) {
    const h = heightMemo.get(b.id) || 48;
    if (rightTotal <= leftTotal) {
      rightBranches.push({ node: b, height: h });
      rightTotal += h + V_GAP + 10;
    } else {
      leftBranches.push({ node: b, height: h });
      leftTotal += h + V_GAP + 10;
    }
  }

  if (rightBranches.length) {
    const totalR = rightBranches.reduce((s, b) => s + b.height, 0) + (rightBranches.length - 1) * (V_GAP + 10);
    let cursorY = -totalR / 2;
    for (const b of rightBranches) {
      placeHoriz(b.node.id, rootOwn.w / 2, cursorY + b.height / 2, 1);
      cursorY += b.height + V_GAP + 10;
    }
  }

  if (leftBranches.length) {
    const totalL = leftBranches.reduce((s, b) => s + b.height, 0) + (leftBranches.length - 1) * (V_GAP + 10);
    let cursorY = -totalL / 2;
    for (const b of leftBranches) {
      placeHoriz(b.node.id, -rootOwn.w / 2, cursorY + b.height / 2, -1);
      cursorY += b.height + V_GAP + 10;
    }
  }
}
