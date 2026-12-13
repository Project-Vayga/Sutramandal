import mammoth from 'mammoth';
import { normalizeNode } from './layoutEngine';
import { getPalette } from './palettes';
import type { MindmapNode, PaletteKey } from './types';

interface OutlineItem {
  title: string;
  notes: string;
  children: OutlineItem[];
}

export async function readDocumentFileToMarkdown(file: File): Promise<{
  text: string;
  summary: string;
}> {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.docx')) {
    const arrayBuffer = await file.arrayBuffer();
    const res = await mammoth.convertToMarkdown({ arrayBuffer });
    return { text: res.value || '', summary: `Loaded DOCX: ${file.name}` };
  }

  if (lower.endsWith('.pdf')) {
    if (!window.pdfjsLib) {
      throw new Error('PDF parser is still loading. Please try again in a moment.');
    }
    window.pdfjsLib.GlobalWorkerOptions.workerSrc =
      'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    const arrayBuffer = await file.arrayBuffer();
    const pdfDoc = await window.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    const outline = await pdfDoc.getOutline();

    if (outline && outline.length) {
      const mdLines: string[] = [];
      const walk = async (items: typeof outline, depth: number): Promise<void> => {
        const prefix = '#'.repeat(Math.min(depth + 1, 4));
        for (const item of items) {
          const title = (item.title || 'Section').trim();
          let pageStr = '';
          try {
            if (typeof item.dest === 'string') {
              const dest = await pdfDoc.getDestination(item.dest);
              if (dest && dest[0]) pageStr = ` (p. ${(await pdfDoc.getPageIndex(dest[0])) + 1})`;
            } else if (Array.isArray(item.dest) && item.dest[0]) {
              pageStr = ` (p. ${(await pdfDoc.getPageIndex(item.dest[0])) + 1})`;
            }
          } catch {
            // ignore unresolvable bookmark target
          }
          mdLines.push(`${prefix} ${title}${pageStr}`);
          if (item.items && item.items.length) {
            await walk(item.items, depth + 1);
          }
        }
      };
      await walk(outline, 0);
      if (mdLines.length >= 3) {
        return {
          text: `# ${file.name.replace(/\.pdf$/i, '')}\n${mdLines.join('\n')}`,
          summary: `Extracted Table of Contents (${mdLines.length} sections across ${pdfDoc.numPages} pages)`,
        };
      }
    }

    const endPage = Math.min(25, pdfDoc.numPages);
    let fullText = `# ${file.name.replace(/\.pdf$/i, '')}\n`;
    for (let p = 1; p <= endPage; p++) {
      const page = await pdfDoc.getPage(p);
      const content = await page.getTextContent();
      const strings = content.items.map((i) => i.str || '');
      fullText += `## Page ${p}\n${strings.join(' ')}\n\n`;
    }
    return {
      text: fullText.trim(),
      summary: `Extracted pages 1–${endPage} of ${pdfDoc.numPages}`,
    };
  }

  const text = await file.text();
  return { text, summary: `Loaded: ${file.name}` };
}

export function parseDocumentOffline(
  rawText: string,
  paletteKey: PaletteKey,
  autoFoldDense = true
): MindmapNode[] {
  const lines = rawText.split(/\r?\n/);
  const tree: OutlineItem = { title: 'Document Structure', notes: '', children: [] };
  let currentH2: OutlineItem | null = null;
  let currentH3: OutlineItem | null = null;
  let foundRoot = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('# ') && !foundRoot) {
      tree.title = line.replace(/^#\s+/, '').trim();
      foundRoot = true;
      currentH2 = null;
      currentH3 = null;
    } else if (line.startsWith('## ') || (!foundRoot && /^[A-Z0-9][A-Z0-9\s:&\-]{3,48}$/.test(line))) {
      const heading = line.replace(/^##\s+/, '').trim();
      if (!foundRoot) {
        tree.title = heading;
        foundRoot = true;
      } else {
        currentH2 = { title: heading, notes: '', children: [] };
        tree.children.push(currentH2);
        currentH3 = null;
      }
    } else if (line.startsWith('### ') || line.startsWith('#### ')) {
      const subHeading = line.replace(/^#{3,4}\s+/, '').trim();
      if (!currentH2) {
        currentH2 = { title: 'Key Sections', notes: '', children: [] };
        tree.children.push(currentH2);
      }
      currentH3 = { title: subHeading, notes: '', children: [] };
      currentH2.children.push(currentH3);
    } else if (/^[-*•]\s+/.test(line) || /^\d+\.\s+/.test(line)) {
      const bulletText = line.replace(/^([-*•]|\d+\.)\s+/, '').trim();
      if (!currentH2) {
        currentH2 = { title: 'Main Points', notes: '', children: [] };
        tree.children.push(currentH2);
      }
      currentH3 = { title: bulletText, notes: '', children: [] };
      currentH2.children.push(currentH3);
    } else {
      if (currentH3) currentH3.notes = currentH3.notes ? `${currentH3.notes}\n${line}` : line;
      else if (currentH2) currentH2.notes = currentH2.notes ? `${currentH2.notes}\n${line}` : line;
      else tree.notes = tree.notes ? `${tree.notes}\n${line}` : line;
    }
  }

  if (!tree.children.length) {
    const sentences = rawText.split(/(?<=[.!?])\s+/).filter((s) => s.trim().length > 10);
    if (sentences.length) {
      tree.title = sentences[0].slice(0, 52);
      sentences.slice(1, 11).forEach((s, idx) => {
        tree.children.push({ title: `Point ${idx + 1}: ${s.slice(0, 38)}...`, notes: s, children: [] });
      });
    }
  }

  const pal = getPalette(paletteKey);
  const newNodes: MindmapNode[] = [];
  const rootNode = normalizeNode(
    {
      id: 'root',
      parentId: null,
      text: (tree.title || 'Document Overview').slice(0, 72),
      x: 0,
      y: 0,
      accent: pal.rootFill,
      fillMode: 'solid',
      fontSize: 20,
      bold: true,
      notes: tree.notes,
    },
    0,
    paletteKey
  );
  newNodes.push(rootNode);

  const addRecursive = (parent: MindmapNode, kids: OutlineItem[], depth: number, branchAccent: string): void => {
    kids.forEach((item, idx) => {
      const accent = depth === 1 ? pal.swatches[idx % pal.swatches.length] : branchAccent;
      const childId = `${parent.id}_c${idx}_${Math.random().toString(36).slice(2, 6)}`;
      const child = normalizeNode(
        {
          id: childId,
          parentId: parent.id,
          text: (item.title || 'Section').slice(0, 68),
          x: 0,
          y: 0,
          accent,
          fillMode: 'outline',
          notes: item.notes,
          collapsed: false,
        },
        newNodes.length,
        paletteKey
      );
      newNodes.push(child);
      if (item.children.length) addRecursive(child, item.children, depth + 1, accent);
    });
  };

  addRecursive(rootNode, tree.children, 1, pal.coral);

  if (autoFoldDense && newNodes.length > 25) {
    const depthMap = new Map<string, number>([['root', 0]]);
    for (const n of newNodes) {
      if (n.parentId && depthMap.has(n.parentId)) {
        depthMap.set(n.id, (depthMap.get(n.parentId) || 0) + 1);
      }
    }
    for (const n of newNodes) {
      const d = depthMap.get(n.id) || 0;
      if (d >= 2 && newNodes.some((c) => c.parentId === n.id)) {
        n.collapsed = true;
      }
    }
  }

  return newNodes;
}
