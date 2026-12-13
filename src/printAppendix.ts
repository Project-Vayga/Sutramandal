import type { SketchStroke, YantraSketchCard } from '@project-yantra/yantra-sdk';
import { drawMapOnContext } from './canvasRenderer';
import { computeNodeLayout, isNodeVisible } from './layoutEngine';
import type { MindmapState } from './types';

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

type RawStrokePoint = { x: number; y: number } | [number, number];

function extractStrokePoints(st: SketchStroke): Array<{ x: number; y: number }> {
  const raw = (st as unknown as { pts?: RawStrokePoint[]; points?: RawStrokePoint[] });
  const list = raw.pts || raw.points || [];
  const out: Array<{ x: number; y: number }> = [];
  for (const pt of list) {
    if (Array.isArray(pt) && pt.length >= 2) {
      out.push({ x: Number(pt[0]), y: Number(pt[1]) });
    } else if (pt && typeof pt === 'object' && 'x' in pt && 'y' in pt) {
      out.push({ x: Number(pt.x), y: Number(pt.y) });
    }
  }
  return out;
}

function renderSketchToSvg(sk: YantraSketchCard): string {
  const strokes: SketchStroke[] = sk.strokes || [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const parsedStrokes = strokes.map((st) => ({
    stroke: st,
    pts: extractStrokePoints(st),
  }));

  for (const { pts } of parsedStrokes) {
    for (const pt of pts) {
      minX = Math.min(minX, pt.x);
      minY = Math.min(minY, pt.y);
      maxX = Math.max(maxX, pt.x);
      maxY = Math.max(maxY, pt.y);
    }
  }
  if (!Number.isFinite(minX)) {
    return '<div style="color:#777;font-size:12px;">(Empty sketch)</div>';
  }
  const pad = 12;
  const vbX = Math.floor(minX - pad);
  const vbY = Math.floor(minY - pad);
  const vbW = Math.max(60, Math.ceil(maxX - minX + pad * 2));
  const vbH = Math.max(40, Math.ceil(maxY - minY + pad * 2));
  const paths = parsedStrokes
    .filter(({ pts }) => pts.length > 0)
    .map(({ stroke, pts }) => {
      const d = pts
        .map((p: { x: number; y: number }, idx: number) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
        .join(' ');
      return `<path d="${d}" fill="none" stroke="${escapeHtml(stroke.color || '#1C1E21')}" stroke-width="${stroke.width || 2.2}" stroke-linecap="round" stroke-linejoin="round" />`;
    })
    .join('');
  return `<svg viewBox="${vbX} ${vbY} ${vbW} ${vbH}" style="width:100%;max-height:240px;background:#fff;border:1px solid #d5cbb8;border-radius:6px;">${paths}</svg>`;
}

/**
 * Renders Page 1 as a clean Mindmap (without stickies/sketches cluttering the canvas)
 * and Page 2+ as a structured Appendix with Sticky Notes, Node Descriptions, and Sketches.
 */
export function exportPrintWithSeparateAppendix(
  measureCtx: CanvasRenderingContext2D,
  state: MindmapState
): void {
  const cleanState: MindmapState = {
    ...state,
    stickies: [],
    sketches: [],
  };

  const visibleNodes = cleanState.nodes.filter((n) => isNodeVisible(cleanState.nodes, n));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of visibleNodes) {
    const { w, h } = computeNodeLayout(measureCtx, n, cleanState.palette);
    minX = Math.min(minX, n.x - w / 2);
    maxX = Math.max(maxX, n.x + w / 2);
    minY = Math.min(minY, n.y - h / 2);
    maxY = Math.max(maxY, n.y + h / 2);
  }
  if (!Number.isFinite(minX)) {
    minX = -300;
    maxX = 300;
    minY = -200;
    maxY = 200;
  }

  const pad = 70;
  const mapW = Math.max(600, maxX - minX + pad * 2);
  const mapH = Math.max(400, maxY - minY + pad * 2);
  const off = document.createElement('canvas');
  const scale = Math.min(2, 2200 / Math.max(mapW, mapH));
  off.width = Math.round(mapW * scale);
  off.height = Math.round(mapH * scale);
  const octx = off.getContext('2d');
  if (octx) {
    octx.fillStyle = '#F3EFE6';
    octx.fillRect(0, 0, off.width, off.height);
    octx.setTransform(scale, 0, 0, scale, 0, 0);
    drawMapOnContext(octx, cleanState, -(minX - pad), -(minY - pad), 1, false);
  }
  const mapDataUrl = off.toDataURL('image/png');

  const nodeNotes = state.nodes.filter((n) => (n.notes || '').trim().length > 0);
  const hasAppendix = state.stickies.length > 0 || state.sketches.length > 0 || nodeNotes.length > 0;

  const stickiesHtml = state.stickies
    .map(
      (st) => `
      <div class="card" style="border-left:4px solid ${escapeHtml(st.accent || '#D49B35')};">
        <div class="card-type">STICKY NOTE</div>
        <div class="card-body">${escapeHtml(st.text || '')}</div>
      </div>`
    )
    .join('');

  const sketchesHtml = state.sketches
    .map(
      (sk) => `
      <div class="card">
        <div class="card-type">FREEHAND SKETCH${sk.caption ? ` — ${escapeHtml(sk.caption)}` : ''}</div>
        ${renderSketchToSvg(sk)}
      </div>`
    )
    .join('');

  const nodeNotesHtml = nodeNotes
    .map(
      (n) => `
      <div class="card" style="border-left:4px solid ${escapeHtml(n.accent || '#C84B31')};">
        <div class="card-type">NODE: ${escapeHtml(n.text.replace(/\n/g, ' '))}</div>
        <div class="card-body">${escapeHtml(n.notes || '')}</div>
      </div>`
    )
    .join('');

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(state.mapTitle || 'Mandala Mindmap')}</title>
  <style>
    @page { size: landscape; margin: 12mm; }
    body { font-family: Georgia, serif; color: #1C1E21; margin: 0; background: #fff; }
    .page-map { page-break-after: ${hasAppendix ? 'always' : 'auto'}; text-align: center; }
    .map-title { font-size: 20px; font-weight: 700; margin: 0 0 8px; text-align: left; }
    .map-img { max-width: 100%; max-height: 82vh; border: 1px solid #d5cbb8; border-radius: 6px; }
    .appendix { padding-top: 4px; }
    .appendix h2 { font-size: 18px; border-bottom: 1px solid #d5cbb8; padding-bottom: 6px; margin: 0 0 14px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 12px; }
    .card { border: 1px solid #d5cbb8; border-radius: 8px; padding: 10px 12px; background: #FAF8F4; break-inside: avoid; }
    .card-type { font-family: monospace; font-size: 10px; letter-spacing: 0.08em; color: #5C4033; margin-bottom: 6px; font-weight: 700; }
    .card-body { font-size: 13px; line-height: 1.5; white-space: pre-wrap; word-wrap: break-word; }
  </style>
</head>
<body>
  <section class="page-map">
    <h1 class="map-title">${escapeHtml(state.mapTitle || 'Mandala Mindmap')}</h1>
    <img class="map-img" src="${mapDataUrl}" alt="Mindmap" />
  </section>
  ${
    hasAppendix
      ? `<section class="appendix">
          <h2>Notes, Descriptions &amp; Sketches Appendix</h2>
          <div class="grid">
            ${nodeNotesHtml}
            ${stickiesHtml}
            ${sketchesHtml}
          </div>
        </section>`
      : ''
  }
  <script>window.onload = () => { setTimeout(() => window.print(), 250); };</script>
</body>
</html>`;

  const win = window.open('', '_blank');
  if (win) {
    win.document.open();
    win.document.write(html);
    win.document.close();
  } else {
    alert('Pop-up blocked. Please allow pop-ups to open the print-ready PDF view.');
  }
}
