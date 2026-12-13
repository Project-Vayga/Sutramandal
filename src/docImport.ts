interface PdfJsTextItem {
  str?: string;
}

interface PdfJsPage {
  getTextContent: () => Promise<{ items: PdfJsTextItem[] }>;
}

interface PdfJsDocument {
  numPages: number;
  getPage: (pageNumber: number) => Promise<PdfJsPage>;
}

interface PdfJsLib {
  GlobalWorkerOptions?: { workerSrc?: string };
  getDocument: (params: { data: ArrayBuffer }) => { promise: Promise<PdfJsDocument> };
}

function getPdfJs(): PdfJsLib | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { pdfjsLib?: PdfJsLib }).pdfjsLib;
}

function stripHtmlToText(html: string): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  return (doc.body?.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
}

async function extractPdfAllPages(
  file: File,
  onProgress?: (msg: string) => void
): Promise<{ text: string; summary: string }> {
  const pdfjs = getPdfJs();
  if (!pdfjs) {
    throw new Error('PDF reader library is still loading. Please wait a moment and try again.');
  }
  if (pdfjs.GlobalWorkerOptions && !pdfjs.GlobalWorkerOptions.workerSrc) {
    pdfjs.GlobalWorkerOptions.workerSrc =
      'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  }

  const buffer = await file.arrayBuffer();
  const pdf = await pdfjs.getDocument({ data: buffer }).promise;
  const totalPages = pdf.numPages;
  const pageTexts: string[] = [];

  for (let p = 1; p <= totalPages; p++) {
    if (p === 1 || p % 5 === 0 || p === totalPages) {
      onProgress?.(`Extracting page ${p} of ${totalPages}…`);
    }
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    const joined = content.items
      .map((item) => (typeof item.str === 'string' ? item.str : ''))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (joined) {
      pageTexts.push(`[Page ${p}]\n${joined}`);
    }
  }

  const fullText = pageTexts.join('\n\n');
  return {
    text: fullText,
    summary: `Extracted all ${totalPages} pages (${Math.round(fullText.length / 1000)}k chars) from ${file.name}`,
  };
}

export async function readDocumentFileToMarkdown(
  file: File,
  onProgress?: (msg: string) => void
): Promise<{ text: string; summary: string }> {
  const lower = file.name.toLowerCase();

  if (lower.endsWith('.pdf')) {
    return extractPdfAllPages(file, onProgress);
  }

  if (lower.endsWith('.html') || lower.endsWith('.htm')) {
    const raw = await file.text();
    const cleaned = stripHtmlToText(raw);
    return {
      text: cleaned,
      summary: `Extracted ${Math.round(cleaned.length / 1000)}k chars from ${file.name}`,
    };
  }

  if (lower.endsWith('.docx')) {
    // Lightweight plain-text fallback for DOCX if mammoth is not bundled
    const raw = await file.text();
    const xmlMatches = raw.match(/<w:t[^>]*>([^<]+)<\/w:t>/g);
    if (xmlMatches && xmlMatches.length > 0) {
      const cleaned = xmlMatches
        .map((m) => m.replace(/<[^>]+>/g, ''))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      return {
        text: cleaned,
        summary: `Extracted ${Math.round(cleaned.length / 1000)}k chars from ${file.name}`,
      };
    }
    return {
      text: raw,
      summary: `Loaded ${file.name}`,
    };
  }

  // .md, .txt, and other plain text documents
  const text = await file.text();
  return {
    text,
    summary: `Loaded ${Math.round(text.length / 1000)}k chars from ${file.name}`,
  };
}
