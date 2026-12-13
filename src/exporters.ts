import { jsPDF } from 'jspdf';
import { measureSketchCard, measureSticky } from '@project-yantra/yantra-sdk';
import { drawMapOnContext } from './canvasRenderer';
import { computeNodeLayout, isNodeVisible } from './layoutEngine';
import { escapeXML } from './mmSerializer';
import { getPalette } from './palettes';
import type { MindmapState } from './types';

export function getRootSlug(state: MindmapState): string {
  const titleSource =
    state.mapTitle && state.mapTitle !== 'Untitled Mindmap'
      ? state.mapTitle
      : state.nodes.find((n) => !n.parentId)?.text || 'mandala';
  return (
    titleSource
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'mandala'
  );
}

export function downloadFile(content: string, filename: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

async function renderOffscreenMap(
  ctx: CanvasRenderingContext2D,
  state: MindmapState
): Promise<{ canvas: HTMLCanvasElement; width: number; height: number }> {
  await document.fonts.ready;
  const pal = getPalette(state.palette);
  const visibleNodes = state.nodes.filter((n) => isNodeVisible(state.nodes, n));

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const n of visibleNodes) {
    const { w, h } = computeNodeLayout(ctx, n, state.palette);
    minX = Math.min(minX, n.x - w / 2);
    maxX = Math.max(maxX, n.x + w / 2);
    minY = Math.min(minY, n.y - h / 2);
    maxY = Math.max(maxY, n.y + h / 2);
  }
  for (const s of state.stickies || []) {
    const { w, h } = measureSticky(ctx, s);
    minX = Math.min(minX, s.x - w / 2);
    maxX = Math.max(maxX, s.x + w / 2);
    minY = Math.min(minY, s.y - h / 2);
    maxY = Math.max(maxY, s.y + h / 2);
  }
  for (const sk of state.sketches || []) {
    const { w, h } = measureSketchCard(sk);
    minX = Math.min(minX, sk.x - w / 2);
    maxX = Math.max(maxX, sk.x + w / 2);
    minY = Math.min(minY, sk.y - h / 2);
    maxY = Math.max(maxY, sk.y + h / 2);
  }

  if (!Number.isFinite(minX)) {
    minX = -200;
    maxX = 200;
    minY = -150;
    maxY = 150;
  }

  const titleHeaderH = 74;
  const margin = 80;
  const width = Math.max(maxX - minX + margin * 2, 860);
  const height = Math.max(maxY - minY + margin * 2 + titleHeaderH + 40, 560);

  const scaleDPI = 2;
  const offCanvas = document.createElement('canvas');
  offCanvas.width = width * scaleDPI;
  offCanvas.height = height * scaleDPI;
  const offCtx = offCanvas.getContext('2d')!;
  offCtx.scale(scaleDPI, scaleDPI);

  offCtx.fillStyle = pal.canvasBg;
  offCtx.fillRect(0, 0, width, height);

  offCtx.fillStyle = pal.coral;
  offCtx.fillRect(36, 28, 5, 42);
  offCtx.font = `700 24px ${pal.nodeFont}`;
  offCtx.fillStyle = pal.ink;
  offCtx.textAlign = 'left';
  offCtx.textBaseline = 'top';
  offCtx.fillText(state.mapTitle || 'Untitled Mindmap', 50, 28);

  if (state.mapSubtitle) {
    offCtx.font = '400 12px "Space Mono", monospace';
    offCtx.fillStyle = pal.ash;
    offCtx.fillText(state.mapSubtitle, 50, 56);
  }

  drawMapOnContext(offCtx, state, -minX + margin, -minY + margin + titleHeaderH, 1, false);

  offCtx.font = '400 11px "Space Mono", monospace';
  offCtx.fillStyle = pal.ash;
  offCtx.textAlign = 'right';
  offCtx.fillText('MANDALA // SPATIAL THINKING', width - 32, height - 22);

  return { canvas: offCanvas, width, height };
}

export async function exportSinglePagePDF(
  ctx: CanvasRenderingContext2D,
  state: MindmapState
): Promise<void> {
  const { canvas, width, height } = await renderOffscreenMap(ctx, state);
  const imgData = canvas.toDataURL('image/png', 1.0);
  const pdf = new jsPDF({
    orientation: width >= height ? 'landscape' : 'portrait',
    unit: 'pt',
    format: [width, height],
  });
  pdf.addImage(imgData, 'PNG', 0, 0, width, height);
  pdf.save(`${getRootSlug(state)}-mandala.pdf`);
}

export async function exportHighResPNG(
  ctx: CanvasRenderingContext2D,
  state: MindmapState
): Promise<void> {
  const { canvas } = await renderOffscreenMap(ctx, state);
  const a = document.createElement('a');
  a.href = canvas.toDataURL('image/png', 1.0);
  a.download = `${getRootSlug(state)}-mandala.png`;
  a.click();
}

export function exportOPML(state: MindmapState): void {
  const root = state.nodes.find((n) => !n.parentId) || state.nodes[0];
  if (!root) return;
  const buildOutline = (node: typeof root): string => {
    const kids = state.nodes.filter((n) => n.parentId === node.id);
    const noteAttr = node.notes ? ` _note="${escapeXML(node.notes)}"` : '';
    if (!kids.length) return `<outline text="${escapeXML(node.text)}"${noteAttr} />`;
    return `<outline text="${escapeXML(node.text)}"${noteAttr}>\n${kids.map(buildOutline).join('\n')}\n</outline>`;
  };
  const opml = `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n<head><title>${escapeXML(state.mapTitle || root.text)}</title></head>\n<body>\n${buildOutline(root)}\n</body>\n</opml>`;
  downloadFile(opml, `${getRootSlug(state)}.opml`, 'text/x-opml');
}

export function exportMarkdown(state: MindmapState): void {
  const root = state.nodes.find((n) => !n.parentId) || state.nodes[0];
  if (!root) return;
  let md = `# ${state.mapTitle || root.text}\n`;
  if (state.mapSubtitle) md += `_${state.mapSubtitle}_\n\n`;
  if (root.notes) md += `> ${root.notes}\n\n`;
  const walk = (parentId: string, depth: number): void => {
    for (const c of state.nodes.filter((n) => n.parentId === parentId)) {
      md += `${'  '.repeat(depth)}- **${c.text.replace(/\n/g, ' ')}**\n`;
      if (c.notes) md += `${'  '.repeat(depth + 1)}_Note:_ ${c.notes}\n`;
      walk(c.id, depth + 1);
    }
  };
  walk(root.id, 0);
  if (state.stickies.length) {
    md += '\n## Floating Notes\n';
    for (const s of state.stickies) md += `- ${s.text.replace(/\n/g, ' ')}\n`;
  }
  if (state.sketches.length) {
    md += `\n## Freehand Sketches (${state.sketches.length})\n`;
    state.sketches.forEach((sk, i) => {
      md += `- Sketch ${i + 1}${sk.caption ? `: ${sk.caption}` : ''}\n`;
    });
  }
  downloadFile(md, `${getRootSlug(state)}.md`, 'text/markdown');
}

export function exportJSON(state: MindmapState): void {
  downloadFile(
    JSON.stringify(
      {
        mapTitle: state.mapTitle,
        mapSubtitle: state.mapSubtitle,
        layoutMode: state.layoutMode,
        palette: state.palette,
        nodes: state.nodes,
        stickies: state.stickies,
        sketches: state.sketches,
      },
      null,
      2
    ),
    `${getRootSlug(state)}.mandala.json`,
    'application/json'
  );
}
