declare module 'mammoth' {
  export function convertToMarkdown(input: { arrayBuffer: ArrayBuffer }): Promise<{ value: string }>;
  const mammoth: {
    convertToMarkdown: (input: { arrayBuffer: ArrayBuffer }) => Promise<{ value: string }>;
  };
  export default mammoth;
}

interface PdfOutlineItem {
  title?: string;
  dest?: string | unknown[];
  items?: PdfOutlineItem[];
}

interface PdfDocumentProxy {
  numPages: number;
  getOutline: () => Promise<PdfOutlineItem[] | null>;
  getDestination: (id: string) => Promise<unknown[] | null>;
  getPageIndex: (ref: unknown) => Promise<number>;
  getPage: (pageNumber: number) => Promise<{
    getTextContent: () => Promise<{ items: Array<{ str?: string }> }>;
  }>;
}

interface Window {
  pdfjsLib?: {
    GlobalWorkerOptions: { workerSrc: string };
    getDocument: (src: { data: ArrayBuffer }) => { promise: Promise<PdfDocumentProxy> };
  };
}
