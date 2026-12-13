import { downloadFile } from './exporters';
import type { ScannedSectionMatch } from './guidedImport';
import { yantraStorage } from './yantraClient';

export interface MandalaTopicPass {
  id: string;
  passName: string;
  topicQuery: string;
  maxBuckets: number;
  scanModelLabel: string;
  createdAt: string;
  matches: ScannedSectionMatch[];
}

export interface MandalaLibraryDocument {
  id: string;
  docName: string;
  docSummary: string;
  extractedText: string;
  updatedAt: string;
  cloudSyncedAt?: string;
  passes: MandalaTopicPass[];
}

export interface CloudLibraryIndexEntry {
  id: string;
  docName: string;
  docSummary: string;
  passCount: number;
  updatedAt: string;
  fileName: string;
}

const DB_NAME = 'mandala_doc_library_v1';
const DB_VERSION = 1;
const STORE_NAME = 'documents';
const CLOUD_FOLDER = 'Mandala-Scans';
const CLOUD_INDEX_FILE = 'library-index.json';
const LEGACY_CACHE_KEY = 'mandala_active_scan_cache_v1';

function openLibraryDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available in this browser.'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open Mandala Document Library.'));
  });
}

function normalizePass(raw: Partial<MandalaTopicPass>, idx: number): MandalaTopicPass {
  const matches = Array.isArray(raw.matches)
    ? raw.matches.map((m, mIdx) => ({
        id: m.id || `sec_${idx}_${mIdx}_${Date.now()}`,
        queryTopic: String(m.queryTopic || 'Overview'),
        heading: String(m.heading || 'Key Section'),
        pages: String(m.pages || 'Unnumbered'),
        snippet: String(m.snippet || ''),
        fullText: String(m.fullText || m.snippet || ''),
        confirmed: m.confirmed !== false,
      }))
    : [];
  return {
    id: raw.id || `pass_${idx}_${Date.now()}`,
    passName: (raw.passName || raw.topicQuery || `Pass ${idx + 1}`).trim().slice(0, 48),
    topicQuery: String(raw.topicQuery || ''),
    maxBuckets: typeof raw.maxBuckets === 'number' ? raw.maxBuckets : 2,
    scanModelLabel: String(raw.scanModelLabel || 'AI Model'),
    createdAt: raw.createdAt || new Date().toLocaleString(),
    matches,
  };
}

function normalizeDocument(raw: Partial<MandalaLibraryDocument>): MandalaLibraryDocument {
  const passes = Array.isArray(raw.passes)
    ? raw.passes.map((p, idx) => normalizePass(p, idx))
    : [];
  return {
    id: raw.id || `doc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    docName: (raw.docName || 'Untitled Document').trim(),
    docSummary: String(raw.docSummary || ''),
    extractedText: String(raw.extractedText || ''),
    updatedAt: raw.updatedAt || new Date().toLocaleString(),
    cloudSyncedAt: raw.cloudSyncedAt,
    passes,
  };
}

export async function listLibraryDocuments(): Promise<MandalaLibraryDocument[]> {
  const db = await openLibraryDb();
  const docs = await new Promise<MandalaLibraryDocument[]>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.getAll();
    req.onsuccess = () => {
      const items = (req.result || []) as Partial<MandalaLibraryDocument>[];
      resolve(items.map((item) => normalizeDocument(item)));
    };
    req.onerror = () => reject(req.error || new Error('Could not read documents from library.'));
  });
  db.close();

  // Migrate any legacy single-cache item from Wave 8 automatically
  try {
    const legacyRaw = localStorage.getItem(LEGACY_CACHE_KEY);
    if (legacyRaw) {
      const legacy = JSON.parse(legacyRaw) as {
        savedAt?: string;
        docName?: string;
        docSummary?: string;
        topicQuery?: string;
        maxBuckets?: number;
        scanModelLabel?: string;
        matches?: ScannedSectionMatch[];
      };
      if (legacy && Array.isArray(legacy.matches) && legacy.matches.length > 0) {
        const migrated = normalizeDocument({
          id: `doc_migrated_${Date.now()}`,
          docName: legacy.docName || 'Cached Document',
          docSummary: legacy.docSummary || `${legacy.matches.length} cached sections`,
          extractedText: '',
          updatedAt: legacy.savedAt || new Date().toLocaleString(),
          passes: [
            {
              id: `pass_migrated_${Date.now()}`,
              passName: (legacy.topicQuery || 'Initial Pass').trim().slice(0, 40) || 'Initial Pass',
              topicQuery: legacy.topicQuery || '',
              maxBuckets: legacy.maxBuckets || 2,
              scanModelLabel: legacy.scanModelLabel || 'AI Model',
              createdAt: legacy.savedAt || new Date().toLocaleString(),
              matches: legacy.matches,
            },
          ],
        });
        await saveLibraryDocument(migrated);
        localStorage.removeItem(LEGACY_CACHE_KEY);
        return [migrated, ...docs];
      }
    }
  } catch {
    // ignore migration errors
  }

  return docs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function saveLibraryDocument(doc: MandalaLibraryDocument): Promise<MandalaLibraryDocument> {
  const clean = normalizeDocument({
    ...doc,
    updatedAt: new Date().toLocaleString(),
  });
  const db = await openLibraryDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const req = store.put(clean);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error || new Error('Could not save document to IndexedDB.'));
  });
  db.close();
  return clean;
}

export async function deleteLibraryDocument(docId: string): Promise<void> {
  const db = await openLibraryDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const req = store.delete(docId);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error || new Error('Could not delete document.'));
  });
  db.close();
}

export function exportLibraryDocumentToFile(doc: MandalaLibraryDocument): string {
  const slug =
    doc.docName
      .replace(/\.[^.]+$/, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'mandala-document';
  const fileName = `${slug}.mandala-doc.json`;
  const payload = {
    format: 'mandala-doc-library',
    version: 1,
    document: doc,
  };
  downloadFile(JSON.stringify(payload, null, 2), fileName, 'application/json');
  return fileName;
}

export function parseLibraryDocumentFile(rawText: string, fallbackName: string): MandalaLibraryDocument {
  const parsed = JSON.parse(rawText) as {
    document?: Partial<MandalaLibraryDocument>;
    docName?: string;
    matches?: ScannedSectionMatch[];
    topicQuery?: string;
    docSummary?: string;
    savedAt?: string;
    maxBuckets?: number;
    scanModelLabel?: string;
  };

  if (parsed && parsed.document && typeof parsed.document === 'object') {
    return normalizeDocument({
      ...parsed.document,
      id: parsed.document.id || `doc_${Date.now()}`,
      docName: parsed.document.docName || fallbackName.replace(/\.mandala-doc\.json$/i, ''),
    });
  }

  // Also accept Wave 8 .mandala-scan.json files seamlessly
  if (parsed && Array.isArray(parsed.matches) && parsed.matches.length > 0) {
    return normalizeDocument({
      id: `doc_${Date.now()}`,
      docName: parsed.docName || fallbackName.replace(/\.(mandala-scan|mandala-doc)\.json$/i, ''),
      docSummary: parsed.docSummary || `Imported ${parsed.matches.length} sections`,
      extractedText: '',
      updatedAt: parsed.savedAt || new Date().toLocaleString(),
      passes: [
        {
          id: `pass_${Date.now()}`,
          passName: (parsed.topicQuery || 'Imported Pass').trim().slice(0, 40) || 'Imported Pass',
          topicQuery: parsed.topicQuery || '',
          maxBuckets: parsed.maxBuckets || 2,
          scanModelLabel: parsed.scanModelLabel || 'Imported',
          createdAt: parsed.savedAt || new Date().toLocaleString(),
          matches: parsed.matches,
        },
      ],
    });
  }

  throw new Error('This file is not a valid Mandala Document Library (.mandala-doc.json) bundle.');
}

function cloudFileNameForDoc(doc: MandalaLibraryDocument): string {
  const safeId = doc.id.replace(/[^a-zA-Z0-9_-]/g, '_');
  return `${safeId}.mandala-doc.json`;
}

/**
 * Syncs a named document (extracted pages + all topic passes) to Google Drive or OneDrive
 * under the root 'Mandala-Scans' folder so it can be recalled on any device.
 */
export async function syncLibraryDocumentToCloud(
  doc: MandalaLibraryDocument
): Promise<MandalaLibraryDocument> {
  const syncedDoc = normalizeDocument({
    ...doc,
    cloudSyncedAt: new Date().toLocaleString(),
  });
  const fileName = cloudFileNameForDoc(syncedDoc);

  await yantraStorage.writeJsonToRootFolder(CLOUD_FOLDER, fileName, {
    format: 'mandala-doc-library',
    version: 1,
    document: syncedDoc,
  });

  const existingIndex =
    (await yantraStorage.readJsonFromRootFolder<CloudLibraryIndexEntry[]>(
      CLOUD_FOLDER,
      CLOUD_INDEX_FILE
    )) || [];

  const nextEntry: CloudLibraryIndexEntry = {
    id: syncedDoc.id,
    docName: syncedDoc.docName,
    docSummary: syncedDoc.docSummary,
    passCount: syncedDoc.passes.length,
    updatedAt: syncedDoc.cloudSyncedAt || syncedDoc.updatedAt,
    fileName,
  };

  const nextIndex = [
    nextEntry,
    ...existingIndex.filter((e) => e.id !== syncedDoc.id && e.fileName !== fileName),
  ];

  await yantraStorage.writeJsonToRootFolder(CLOUD_FOLDER, CLOUD_INDEX_FILE, nextIndex);
  return saveLibraryDocument(syncedDoc);
}

export async function listCloudLibraryDocuments(): Promise<CloudLibraryIndexEntry[]> {
  const list = await yantraStorage.readJsonFromRootFolder<CloudLibraryIndexEntry[]>(
    CLOUD_FOLDER,
    CLOUD_INDEX_FILE
  );
  return Array.isArray(list) ? list : [];
}

export async function pullLibraryDocumentFromCloud(
  entry: CloudLibraryIndexEntry
): Promise<MandalaLibraryDocument> {
  const raw = await yantraStorage.readJsonFromRootFolder<{
    document?: Partial<MandalaLibraryDocument>;
  }>(CLOUD_FOLDER, entry.fileName);

  if (!raw || !raw.document) {
    throw new Error(`Could not download "${entry.docName}" from cloud folder ${CLOUD_FOLDER}.`);
  }

  const pulled = normalizeDocument({
    ...raw.document,
    id: raw.document.id || entry.id,
    docName: raw.document.docName || entry.docName,
    cloudSyncedAt: entry.updatedAt,
  });

  return saveLibraryDocument(pulled);
}
