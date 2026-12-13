import { renderSketchCard, renderStickyCard } from '@project-yantra/yantra-sdk';
import { computeNodeLayout, getNodeFontString, INTERNAL_PAD, isNodeVisible } from './layoutEngine';
import { getPalette } from './palettes';
import type { MindmapNode, MindmapState } from './types';

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function drawNodeLines(
  ctx: CanvasRenderingContext2D,
  node: MindmapNode,
  state: MindmapState,
  rx: number,
  ry: number,
  textHex: string,
  layout: ReturnType<typeof computeNodeLayout>
): void {
  const { w, h, lines, lineHeight, totalTextH, dotAllowance } = layout;
  const textLeft = rx + INTERNAL_PAD + dotAllowance;
  const textRight = rx + w - INTERNAL_PAD;
  const textAreaW = textRight - textLeft;

  let startY = node.y - totalTextH / 2 + lineHeight / 2;
  if (node.verticalAlign === 'top') startY = ry + INTERNAL_PAD + lineHeight / 2;
  else if (node.verticalAlign === 'bottom') startY = ry + h - INTERNAL_PAD - totalTextH + lineHeight / 2;

  ctx.font = getNodeFontString(node, state.palette);
  ctx.fillStyle = textHex;
  ctx.textBaseline = 'middle';

  lines.forEach((lineObj, idx) => {
    const ly = startY + idx * lineHeight;
    const isLastLine = idx === lines.length - 1;
    const align = node.textAlign || 'center';

    if (align === 'left' || (align === 'justify' && (isLastLine || lineObj.words.length <= 1))) {
      ctx.textAlign = 'left';
      ctx.fillText(lineObj.text, textLeft, ly);
    } else if (align === 'right') {
      ctx.textAlign = 'right';
      ctx.fillText(lineObj.text, textRight, ly);
    } else if (align === 'justify' && lineObj.words.length > 1 && !isLastLine) {
      ctx.textAlign = 'left';
      const totalWordsWidth = lineObj.words.reduce((acc, wStr) => acc + ctx.measureText(wStr).width, 0);
      const gap = (textAreaW - totalWordsWidth) / (lineObj.words.length - 1);
      let cursorX = textLeft;
      for (const wStr of lineObj.words) {
        ctx.fillText(wStr, cursorX, ly);
        cursorX += ctx.measureText(wStr).width + gap;
      }
    } else {
      ctx.textAlign = 'center';
      ctx.fillText(lineObj.text, textLeft + textAreaW / 2, ly);
    }

    if (node.underline && lineObj.width > 0) {
      let ulStart = textLeft;
      let ulWidth = lineObj.width;
      if (align === 'center') ulStart = textLeft + (textAreaW - lineObj.width) / 2;
      else if (align === 'right') ulStart = textRight - lineObj.width;
      else if (align === 'justify' && !isLastLine && lineObj.words.length > 1) ulWidth = textAreaW;

      ctx.beginPath();
      ctx.moveTo(ulStart, ly + (node.fontSize || 16) * 0.45);
      ctx.lineTo(ulStart + ulWidth, ly + (node.fontSize || 16) * 0.45);
      ctx.strokeStyle = textHex;
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
  });
}

export function drawMapOnContext(
  ctx: CanvasRenderingContext2D,
  state: MindmapState,
  offsetX: number,
  offsetY: number,
  scaleFactor: number,
  showSelection = true
): void {
  const pal = getPalette(state.palette);
  ctx.save();
  ctx.translate(offsetX, offsetY);
  ctx.scale(scaleFactor, scaleFactor);

  // 1. Render Sticky Notes via Yantra SDK (YantraSticky)
  for (const sticky of state.stickies || []) {
    const isSelected = showSelection && state.selectedType === 'sticky' && sticky.id === state.selectedId;
    renderStickyCard(ctx, sticky, {
      isSelected,
      isDarkTheme: Boolean(pal.isDark),
      selectionColor: pal.coral,
      inkColor: pal.ink,
      mutedColor: pal.ash,
      updateBounds: showSelection,
    });
  }

  // 2. Render Freehand Sketches via Yantra SDK (YantraSketch)
  for (const sk of state.sketches || []) {
    const isSelected = showSelection && state.selectedType === 'sketch' && sk.id === state.selectedId;
    renderSketchCard(ctx, sk, {
      isSelected,
      selectionColor: pal.coral,
      defaultAccent: pal.navy,
      updateBounds: showSelection,
    });
  }

  // 3. Render Edges
  const visibleNodes = state.nodes.filter((n) => isNodeVisible(state.nodes, n));
  for (const node of visibleNodes) {
    if (!node.parentId) continue;
    const parent = visibleNodes.find((n) => n.id === node.parentId);
    if (!parent) continue;

    ctx.beginPath();
    if (state.layoutMode === 'top-down') {
      const midY = (parent.y + node.y) / 2;
      ctx.moveTo(parent.x, parent.y);
      ctx.bezierCurveTo(parent.x, midY, node.x, midY, node.x, node.y);
    } else {
      const midX = (parent.x + node.x) / 2;
      ctx.moveTo(parent.x, parent.y);
      ctx.bezierCurveTo(midX, parent.y, midX, node.y, node.x, node.y);
    }
    ctx.strokeStyle = node.accent || pal.ink;
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  // 4. Render Nodes
  for (const node of visibleNodes) {
    const isRoot = !node.parentId;
    const isSelected = showSelection && state.selectedType === 'node' && node.id === state.selectedId;
    const isReparentSource = showSelection && state.reparentSourceId === node.id;
    const layout = computeNodeLayout(ctx, node, state.palette);
    const { w, h } = layout;
    const rx = node.x - w / 2;
    const ry = node.y - h / 2;
    if (showSelection) {
      node._bounds = { x: rx, y: ry, w, h };
    }

    if (isSelected || isReparentSource) {
      drawRoundedRect(ctx, rx - 4, ry - 4, w + 8, h + 8, 6);
      ctx.fillStyle = isReparentSource ? 'rgba(74, 107, 93, 0.24)' : 'rgba(200, 75, 49, 0.16)';
      ctx.fill();
    }

    const isSolid = node.fillMode === 'solid' || isRoot;
    const fillHex = isSolid ? node.accent || pal.rootFill : pal.nodeFill;
    const textHex = isSolid ? (pal.isDark && isRoot ? '#0B1120' : '#FFFFFF') : pal.ink;

    drawRoundedRect(ctx, rx, ry, w, h, 4);
    ctx.fillStyle = fillHex;
    ctx.fill();

    ctx.lineWidth = isSelected ? 2.4 : 1.4;
    ctx.strokeStyle = isSelected ? pal.coral : node.accent || pal.border;
    ctx.stroke();

    const dotX = rx + INTERNAL_PAD + 4;
    ctx.beginPath();
    ctx.arc(dotX, node.y, isRoot ? 4.5 : 3.8, 0, Math.PI * 2);
    ctx.fillStyle = isSolid ? textHex : node.accent || pal.coral;
    ctx.fill();

    drawNodeLines(ctx, node, state, rx, ry, textHex, layout);

    if (node.notes && node.notes.trim().length > 0) {
      ctx.beginPath();
      ctx.arc(rx + w - 6, ry + 6, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = pal.teal;
      ctx.fill();
    }

    const childCount = state.nodes.filter((c) => c.parentId === node.id).length;
    if (node.collapsed && childCount > 0) {
      ctx.beginPath();
      ctx.arc(rx + w + 11, node.y, 9, 0, Math.PI * 2);
      ctx.fillStyle = node.accent || pal.coral;
      ctx.fill();
      ctx.font = '700 10px "Space Mono", monospace';
      ctx.fillStyle = '#FFFFFF';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(`+${childCount}`, rx + w + 11, node.y + 0.5);
    }
  }

  ctx.restore();
}
