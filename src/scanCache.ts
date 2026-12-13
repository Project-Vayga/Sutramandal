import { downloadFile } from './exporters';
import type { ScannedSectionMatch } from './guidedImport';

export interface MandalaScanCache {
  version: 1;
  savedAt: string;
  docName: string;
  docSummary: string;
  topicQuery: string;
  maxBuckets: number;
  scanModelLabel: string;
  matches: ScannedSectionMatch[];
}

const ACTIVE_SCAN_CACHE_KEY = 'mandala_active_scan_cache_v1';

export function loadScanCache(): MandalaScanCache | null {
  try {
    const raw = localStorage.getItem(ACTIVE_SCAN_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<MandalaScanCache>;
    if (!parsed || !Array.isArray(parsed.matches) || parsed.matches.length === 0) {
      return null;
    }
    return {
      version: 1,
      savedAt: parsed.savedAt || new Date().toLocaleString(),
      docName: parsed.docName || 'Scanned Document',
      docSummary: parsed.docSummary || `${parsed.matches.length} cached sections`,
      topicQuery: parsed.topicQuery || '',
      maxBuckets: typeof parsed.maxBuckets === 'number' ? parsed.maxBuckets : 2,
      scanModelLabel: parsed.scanModelLabel || 'AI Model',
      matches: parsed.matches.map((m, idx) => ({
        id: m.id || `cached_${idx}_${Date.now()}`,
        queryTopic: String(m.queryTopic || 'Overview'),
        heading: String(m.heading || 'Key Section'),
        pages: String(m.pages || 'Unnumbered'),
        snippet: String(m.snippet || ''),
        fullText: String(m.fullText || m.snippet || ''),
        confirmed: m.confirmed !== false,
      })),
    };
  } catch {
    return null;
  }
}

export function saveScanCache(cache: MandalaScanCache): boolean {
  try {
    localStorage.setItem(ACTIVE_SCAN_CACHE_KEY, JSON.stringify(cache));
    return true;
  } catch {
    return false;
  }
}

export function deleteScanCache(): void {
  try {
    localStorage.removeItem(ACTIVE_SCAN_CACHE_KEY);
  } catch {
    // ignore
  }
}

export function exportScanCacheToFile(cache: MandalaScanCache): string {
  const slug =
    cache.docName
      .replace(/\.[^.]+$/, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'mandala-scan';
  const fileName = `${slug}.mandala-scan.json`;
  downloadFile(JSON.stringify(cache, null, 2), fileName, 'application/json');
  return fileName;
}

export function parseScanCacheFile(rawText: string, fallbackName: string): MandalaScanCache {
  const parsed = JSON.parse(rawText) as Partial<MandalaScanCache>;
  if (!parsed || !Array.isArray(parsed.matches) || parsed.matches.length === 0) {
    throw new Error('This file does not contain valid Mandala scan sections.');
  }
  return {
    version: 1,
    savedAt: parsed.savedAt || new Date().toLocaleString(),
    docName: parsed.docName || fallbackName.replace(/\.mandala-scan\.json$/i, ''),
    docSummary: parsed.docSummary || `Loaded ${parsed.matches.length} sections from ${fallbackName}`,
    topicQuery: parsed.topicQuery || '',
    maxBuckets: typeof parsed.maxBuckets === 'number' ? parsed.maxBuckets : 2,
    scanModelLabel: parsed.scanModelLabel || 'Loaded Cache',
    matches: parsed.matches.map((m, idx) => ({
      id: m.id || `loaded_${idx}_${Date.now()}`,
      queryTopic: String(m.queryTopic || 'Overview'),
      heading: String(m.heading || 'Key Section'),
      pages: String(m.pages || 'Unnumbered'),
      snippet: String(m.snippet || ''),
      fullText: String(m.fullText || m.snippet || ''),
      confirmed: m.confirmed !== false,
    })),
  };
}
