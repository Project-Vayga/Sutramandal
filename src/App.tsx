import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AuthGatePanel,
  YantraSketchModal,
  measureSketchCard,
  measureSticky,
  normalizeSketch,
  normalizeSticky,
  type SketchStroke,
  type YantraSketchCard,
  type YantraStickyNote,
} from '@project-yantra/yantra-sdk';
import { drawMapOnContext } from './canvasRenderer';
import {
  createCloudFolder,
  getActiveCloudProvider,
  listCloudFolder,
  loadCloudMindmap,
  saveCloudMindmap,
  type CloudFileItem,
  type CloudFolderItem,
  type CloudProviderId,
} from './cloudVault';
import { readDocumentFileToMarkdown } from './docImport';
import {
  downloadFile,
  exportHighResPNG,
  exportMarkdown,
  exportOPML,
  exportSinglePagePDF,
  getRootSlug,
} from './exporters';
import {
  applyAutoLayout,
  computeNodeLayout,
  createDefaultNodes,
  getDescendantNodes,
  isDescendantOf,
  isNodeVisible,
  normalizeNode,
} from './layoutEngine';
import { parseMMString, serializeMindmapToMM } from './mmSerializer';
import { applyPaletteToDom, getPalette, PALETTE_KEYS, PALETTES } from './palettes';
import type {
  LayoutMode,
  MindmapNode,
  MindmapState,
  PaletteKey,
  RecentMapEntry,
  SelectedItemType,
  TextAlign,
  VerticalAlign,
} from './types';
import { ensureRemoteOAuthConfig, MandalaSealIcon, yantraAuth } from './yantraClient';
import { exportPrintWithSeparateAppendix } from './printAppendix';
import {
  clearLocalEncryptedVault,
  inferProviderFromKey,
  loadKeyFromCloudYantraVault,
  loadLocalEncryptedVault,
  saveLocalEncryptedVault,
  type AIProviderId,
  type VaultKeyConfig,
} from './aiVault';
import {
  aiBuildSmartTree,
  aiScanDocumentForTopics,
  fetchKoshModels,
  type KoshModelOption,
  type ScannedSectionMatch,
} from './guidedImport';

function serializeMMWithHidden(state: MindmapState, hiddenIds: string[]): string {
  const xml = serializeMindmapToMM(state);
  if (!hiddenIds.length) return xml;
  const cleanIds = Array.from(new Set(hiddenIds.filter(Boolean))).join(',');
  if (!cleanIds) return xml;
  const marker = `  <sm_hidden ids="${cleanIds}" />
</map>`;
  if (xml.includes('</map>')) {
    return xml.replace(/<\/map>\s*$/, marker);
  }
  return xml;
}

function extractHiddenIdsFromMM(xml: string): string[] {
  const found = new Set<string>();
  const tagMatch = xml.match(/<sm_hidden\s+ids="([^"]*)"\s*\/?>/i);
  if (tagMatch && tagMatch[1]) {
    tagMatch[1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((id) => found.add(id));
  }
  return Array.from(found);
}

interface WorkbookTab {
  id: string;
  title: string;
  mm: string;
  cloudFileId?: string | null;
  cloudFileName?: string | null;
}

const STORAGE_KEY_WORKBOOK = 'sutramandal_workbook_tabs_v1';

const STORAGE_KEY_MM = 'sutramandal_native_mm_v4';
const STORAGE_KEY_META = 'sutramandal_meta_v4';
const STORAGE_KEY_RECENTS = 'sutramandal_recent_maps_v1';
const LEGACY_KEYS = ['sutramandal_native_mm_v3', 'sutramandal_native_mm_v2'];

type DropdownId = 'file' | 'insert' | 'layout' | 'style' | 'export' | null;

function createInitialState(): MindmapState {
  const base: MindmapState = {
    mapId: `map_${Date.now()}`,
    mapTitle: 'Untitled Mindmap',
    mapSubtitle: 'Spatial Overview & Key Relationships',
    layoutMode: 'manual',
    palette: 'sutra',
    nodes: createDefaultNodes('sutra'),
    stickies: [],
    sketches: [],
    selectedId: 'root',
    selectedType: 'node',
    reparentSourceId: null,
    contextBarHidden: true,
    panX: typeof window !== 'undefined' ? window.innerWidth / 2 : 500,
    panY: typeof window !== 'undefined' ? window.innerHeight / 2 : 360,
    scale: 1,
    cloudFileId: null,
    cloudFileName: null,
    cloudProvider: null,
  };

  try {
    const savedMeta = localStorage.getItem(STORAGE_KEY_META);
    if (savedMeta) {
      const meta = JSON.parse(savedMeta) as { mapId?: string; palette?: PaletteKey };
      if (meta.mapId) base.mapId = meta.mapId;
      if (meta.palette && meta.palette in PALETTES) base.palette = meta.palette;
    }

    let savedMM = localStorage.getItem(STORAGE_KEY_MM);
    if (!savedMM) {
      for (const k of LEGACY_KEYS) {
        const legacy = localStorage.getItem(k);
        if (legacy) {
          savedMM = legacy;
          break;
        }
      }
    }
    if (savedMM) {
      const parsed = parseMMString(savedMM, base.palette);
      if (parsed) {
        base.nodes = parsed.nodes;
        base.stickies = parsed.stickies;
        base.sketches = parsed.sketches;
        base.mapTitle = parsed.mapTitle;
        base.mapSubtitle = parsed.mapSubtitle;
        if (parsed.layoutMode) base.layoutMode = parsed.layoutMode;
        if (parsed.palette) base.palette = parsed.palette;
        const root = base.nodes.find((n) => !n.parentId) || base.nodes[0];
        if (root) base.selectedId = root.id;
      }
    }
  } catch {
    // fallback to clean default workspace
  }

  return base;
}

export default function App() {
  // Yantra Startup Credentials Gate (Google / Microsoft / Offline)
  const [authReady, setAuthReady] = useState<boolean>(() => yantraAuth.isUnlocked());
  const [offlineMode, setOfflineMode] = useState<boolean>(false);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const docFileInputRef = useRef<HTMLInputElement | null>(null);

  const stateRef = useRef<MindmapState>(createInitialState());
  const historyRef = useRef<string[]>([]);
  const redoRef = useRef<string[]>([]);
  const rafRef = useRef<number | null>(null);

  const [uiTick, setUiTick] = useState(0);
  const [syncStatus, setSyncStatus] = useState('READY (.MM NATIVE)');
  const [openDropdown, setOpenDropdown] = useState<DropdownId>(null);
  const [notePanelOpen, setNotePanelOpen] = useState(false);

  // Inline Editor State
  const [editingItem, setEditingItem] = useState<{
    item: MindmapNode | YantraStickyNote;
    type: 'node' | 'sticky';
    left: number;
    top: number;
    draft: string;
  } | null>(null);
  const editorTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  // YantraSketchModal State
  const [sketchModal, setSketchModal] = useState<{
    open: boolean;
    editingId: string | null;
    initialStrokes: SketchStroke[];
    initialCaption: string;
  }>({ open: false, editingId: null, initialStrokes: [], initialCaption: '' });

  // Close / Switch Recent Maps Modal
  const [closeModalOpen, setCloseModalOpen] = useState(false);
  const [recentMaps, setRecentMaps] = useState<RecentMapEntry[]>([]);

  // Hidden Canvas Artifacts (Stickies & Sketches closed from view without deleting — persisted in .mm)
  const [hiddenArtifactIds, setHiddenArtifactIds] = useState<string[]>(() => {
    try {
      const savedMM = localStorage.getItem(STORAGE_KEY_MM);
      if (savedMM) return extractHiddenIdsFromMM(savedMM);
    } catch {
      // ignore
    }
    return [];
  });
  const hiddenArtifactIdsRef = useRef<string[]>(hiddenArtifactIds);
  const [hiddenTrayOpen, setHiddenTrayOpen] = useState(false);

  const updateHiddenArtifacts = useCallback((updater: string[] | ((prev: string[]) => string[])) => {
    setHiddenArtifactIds((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      hiddenArtifactIdsRef.current = next;
      return next;
    });
  }, []);

  // On-demand wrappable descriptive text box (closed by default)
  const [detailPopoverNodeId, setDetailPopoverNodeId] = useState<string | null>(null);

  // Multi-map Workbook Tabs (bottom tab bar)
  const [workbookTabs, setWorkbookTabs] = useState<WorkbookTab[]>(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_WORKBOOK);
      if (raw) {
        const parsed = JSON.parse(raw) as WorkbookTab[];
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {
      // ignore
    }
    const init = stateRef.current;
    return [{ id: init.mapId, title: init.mapTitle || 'Main Map', mm: serializeMindmapToMM(init) }];
  });
  const [activeTabId, setActiveTabId] = useState<string>(() => stateRef.current.mapId);

  // Offline / Cloud Sync dirty indicator
  const [isOnline, setIsOnline] = useState<boolean>(() => (typeof navigator !== 'undefined' ? navigator.onLine : true));
  const [cloudDirty, setCloudDirty] = useState<boolean>(false);

  // Guided Document Import Modal (Scan -> Confirm -> Build via Kosh + Workbook Tabs)
  const [docModalOpen, setDocModalOpen] = useState(false);
  const [docSourceText, setDocSourceText] = useState('');
  const [docFileStatus, setDocFileStatus] = useState('Supports .md, .txt, .docx, and 290+ page .pdf (Bookmark/TOC)');
  const [docTargetMode, setDocTargetMode] = useState<'tabs' | 'replace' | 'attach'>('tabs');
  const [docAutoFold, setDocAutoFold] = useState(true);
  const [docTopicQuery, setDocTopicQuery] = useState('');
  const [docMatches, setDocMatches] = useState<ScannedSectionMatch[]>([]);
  const [docStep, setDocStep] = useState<'input' | 'confirm'>('input');
  const [koshModels, setKoshModels] = useState<KoshModelOption[]>([]);
  const [selectedKoshModel, setSelectedKoshModel] = useState<string>('google/gemini-2.5-flash');
  const [docBusy, setDocBusy] = useState<string | null>(null);
  const [docAiError, setDocAiError] = useState<string | null>(null);

  // Yantra Vault API Key State (Encrypted locally or pulled from Cloud .yantra-vault)
  const [vaultConfig, setVaultConfig] = useState<VaultKeyConfig | null>(null);
  const [vaultSetupOpen, setVaultSetupOpen] = useState<boolean>(false);
  const [vaultKeyInput, setVaultKeyInput] = useState<string>('');
  const [vaultProviderInput, setVaultProviderInput] = useState<AIProviderId>('openrouter');
  const [vaultPassphrase, setVaultPassphrase] = useState<string>('');
  const [vaultBusy, setVaultBusy] = useState<boolean>(false);

  // Unified Cloud Vault Modal (Google Drive + OneDrive via YantraAuth)
  const [cloudModalOpen, setCloudModalOpen] = useState(false);
  const [cloudProvider, setCloudProvider] = useState<CloudProviderId>('google-drive');
  const [cloudFolderStack, setCloudFolderStack] = useState<CloudFolderItem[]>([{ id: 'root', name: 'Root' }]);
  const [cloudFolders, setCloudFolders] = useState<CloudFolderItem[]>([]);
  const [cloudFiles, setCloudFiles] = useState<CloudFileItem[]>([]);
  const [cloudFilename, setCloudFilename] = useState('');
  const [cloudLoading, setCloudLoading] = useState(false);
  const [cloudError, setCloudError] = useState<string | null>(null);

  // Interaction State Machine Refs
  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const interactionModeRef = useRef<'idle' | 'node' | 'pan' | 'multitouch'>('idle');
  const activePrimaryPointerRef = useRef<number | null>(null);
  const candidateRef = useRef<{ item: MindmapNode | YantraStickyNote | YantraSketchCard; type: SelectedItemType } | null>(null);
  const dragSubtreeRef = useRef<MindmapNode[]>([]);
  const isDraggingRef = useRef(false);
  const downScreenRef = useRef({ x: 0, y: 0 });
  const lastPanRef = useRef({ x: 0, y: 0 });
  const offsetWorldRef = useRef({ x: 0, y: 0 });
  const pinchRef = useRef({ dist: 0, scale: 1, unlocked: false });
  const tapRef = useRef<{ time: number; id: string | null }>({ time: 0, id: null });
  const longPressTimerRef = useRef<number | null>(null);
  const longPressTriggeredRef = useRef(false);

  const bumpUi = useCallback(() => setUiTick((t) => t + 1), []);

  const clearLongPress = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  const getSelectedItem = useCallback((): MindmapNode | YantraStickyNote | YantraSketchCard | null => {
    const s = stateRef.current;
    if (s.selectedType === 'sticky') return s.stickies.find((x) => x.id === s.selectedId) || null;
    if (s.selectedType === 'sketch') return s.sketches.find((x) => x.id === s.selectedId) || null;
    return s.nodes.find((x) => x.id === s.selectedId) || s.nodes[0] || null;
  }, []);

  const renderNow = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(1, rect.width || window.innerWidth);
    const cssH = Math.max(1, rect.height || window.innerHeight);
    const scaleX = canvas.width / cssW;
    const scaleY = canvas.height / cssH;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0);
    const s = stateRef.current;
    const hiddenSet = new Set(hiddenArtifactIds);
    const visibleState: MindmapState = hiddenSet.size
      ? {
          ...s,
          stickies: s.stickies.filter((st) => !hiddenSet.has(st.id)),
          sketches: s.sketches.filter((sk) => !hiddenSet.has(sk.id)),
        }
      : s;
    drawMapOnContext(ctx, visibleState, s.panX, s.panY, s.scale, true);
  }, [hiddenArtifactIds]);

  const scheduleRender = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      renderNow();
    });
  }, [renderNow]);

  const resizeCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(1, Math.round(rect.width || window.innerWidth));
    const cssH = Math.max(1, Math.round(rect.height || window.innerHeight));
    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    renderNow();
  }, [renderNow]);

  const snapshot = (): string => {
    const s = stateRef.current;
    return JSON.stringify({
      mapTitle: s.mapTitle,
      mapSubtitle: s.mapSubtitle,
      layoutMode: s.layoutMode,
      nodes: s.nodes,
      stickies: s.stickies,
      sketches: s.sketches,
    });
  };

  const pushHistory = useCallback(() => {
    historyRef.current.push(snapshot());
    if (historyRef.current.length > 40) historyRef.current.shift();
    redoRef.current = [];
  }, []);

  const persistState = useCallback(
    (statusMsg?: string) => {
      const s = stateRef.current;
      const rootNode = s.nodes.find((n) => !n.parentId) || s.nodes[0];
      if (rootNode && (!s.mapTitle.trim() || s.mapTitle === 'Untitled Mindmap')) {
        const defaultName = rootNode.text.replace(/\n/g, ' ').trim();
        if (defaultName && defaultName !== 'Central Idea') {
          s.mapTitle = defaultName;
        }
      }
      try {
        const mm = serializeMMWithHidden(s, hiddenArtifactIdsRef.current);
        localStorage.setItem(STORAGE_KEY_MM, mm);
        localStorage.setItem(
          STORAGE_KEY_META,
          JSON.stringify({ mapId: s.mapId, palette: s.palette })
        );
        setWorkbookTabs((prev) => {
          const exists = prev.some((t) => t.id === s.mapId);
          const next = exists
            ? prev.map((t) =>
                t.id === s.mapId
                  ? { ...t, title: s.mapTitle || 'Main Map', mm, cloudFileId: s.cloudFileId, cloudFileName: s.cloudFileName }
                  : t
              )
            : [...prev, { id: s.mapId, title: s.mapTitle || 'Main Map', mm, cloudFileId: s.cloudFileId, cloudFileName: s.cloudFileName }];
          try {
            localStorage.setItem(STORAGE_KEY_WORKBOOK, JSON.stringify(next));
          } catch {
            // ignore
          }
          return next;
        });
        setCloudDirty(true);
      } catch {
        // ignore storage quota issues
      }
      if (statusMsg) setSyncStatus(statusMsg);
      else setSyncStatus('CACHED IN BROWSER');
      bumpUi();
    },
    [bumpUi]
  );

  const archiveToRecents = useCallback(() => {
    const s = stateRef.current;
    if (!s.nodes.length) return;
    try {
      const recents = JSON.parse(localStorage.getItem(STORAGE_KEY_RECENTS) || '[]') as RecentMapEntry[];
      const mm = serializeMMWithHidden(s, hiddenArtifactIdsRef.current);
      const filtered = recents.filter((r) => r.id !== s.mapId && r.title !== s.mapTitle);
      filtered.unshift({
        id: s.mapId,
        title: s.mapTitle || 'Untitled Mindmap',
        nodeCount: s.nodes.length,
        updatedAt: new Date().toLocaleString(),
        mm,
      });
      localStorage.setItem(STORAGE_KEY_RECENTS, JSON.stringify(filtered.slice(0, 12)));
    } catch {
      // ignore
    }
  }, []);

  const fitMapToViewport = useCallback(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    const s = stateRef.current;
    if (!ctx) return;

    const visibleNodes = s.nodes.filter((n) => isNodeVisible(s.nodes, n));
    if (!visibleNodes.length) {
      s.panX = window.innerWidth / 2;
      s.panY = window.innerHeight / 2;
      s.scale = 1;
      scheduleRender();
      bumpUi();
      return;
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of visibleNodes) {
      const { w, h } = computeNodeLayout(ctx, n, s.palette);
      minX = Math.min(minX, n.x - w / 2);
      maxX = Math.max(maxX, n.x + w / 2);
      minY = Math.min(minY, n.y - h / 2);
      maxY = Math.max(maxY, n.y + h / 2);
    }

    const tbH = 92;
    const availW = Math.max(window.innerWidth - 120, 320);
    const availH = Math.max(window.innerHeight - tbH - 90, 260);
    const mapW = Math.max(maxX - minX, 200);
    const mapH = Math.max(maxY - minY, 160);

    const newScale = Math.min(Math.max(Math.min(availW / mapW, availH / mapH), 0.3), 1.15);
    s.scale = newScale;
    s.panX = window.innerWidth / 2 - ((minX + maxX) / 2) * newScale;
    s.panY = tbH + (window.innerHeight - tbH - 50) / 2 - ((minY + maxY) / 2) * newScale;
    scheduleRender();
    bumpUi();
  }, [bumpUi, scheduleRender]);

  // Apply palette + canvas resize + fonts ready
  useEffect(() => {
    applyPaletteToDom(stateRef.current.palette);
  }, [uiTick]);

  useEffect(() => {
    if (!authReady && !offlineMode) return;
    applyPaletteToDom(stateRef.current.palette);
    resizeCanvas();

    const onResize = () => resizeCanvas();
    window.addEventListener('resize', onResize);
    window.visualViewport?.addEventListener('resize', onResize);

    const ro = containerRef.current && window.ResizeObserver ? new ResizeObserver(onResize) : null;
    if (ro && containerRef.current) ro.observe(containerRef.current);

    if (document.fonts?.ready) {
      document.fonts.ready.then(() => {
        const ctx = canvasRef.current?.getContext('2d');
        const s = stateRef.current;
        if (ctx && s.layoutMode !== 'manual') {
          applyAutoLayout(ctx, s.nodes, s.palette, s.layoutMode);
        }
        resizeCanvas();
      });
    }

    return () => {
      window.removeEventListener('resize', onResize);
      window.visualViewport?.removeEventListener('resize', onResize);
      ro?.disconnect();
    };
  }, [authReady, offlineMode, resizeCanvas]);

  // Hydrate shared OAuth config & Kosh model registry + track online/offline state
  useEffect(() => {
    void ensureRemoteOAuthConfig();
    void fetchKoshModels().then((models) => {
      setKoshModels(models);
      if (models.length) setSelectedKoshModel(models[0].id);
    });
    void loadLocalEncryptedVault().then((cfg) => {
      if (cfg) setVaultConfig(cfg);
    });
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  // Close dropdowns on outside click
  useEffect(() => {
    const close = () => setOpenDropdown(null);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, []);

  // Coordinate helpers
  const screenToWorld = useCallback((clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    const rect = canvas?.getBoundingClientRect() || { left: 0, top: 0 };
    const s = stateRef.current;
    return {
      x: (clientX - rect.left - s.panX) / s.scale,
      y: (clientY - rect.top - s.panY) / s.scale,
    };
  }, []);

  const findItemAt = useCallback(
    (wx: number, wy: number): { item: MindmapNode | YantraStickyNote | YantraSketchCard; type: SelectedItemType } | null => {
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (!ctx) return null;
      const s = stateRef.current;
      const hitPad = Math.max(8, 14 / s.scale);

      const visibleNodes = s.nodes.filter((n) => isNodeVisible(s.nodes, n));
      for (let i = visibleNodes.length - 1; i >= 0; i--) {
        const n = visibleNodes[i];
        const b = n._bounds || (() => {
          const { w, h } = computeNodeLayout(ctx, n, s.palette);
          return { x: n.x - w / 2, y: n.y - h / 2, w, h };
        })();
        if (wx >= b.x - hitPad && wx <= b.x + b.w + hitPad && wy >= b.y - hitPad && wy <= b.y + b.h + hitPad) {
          return { item: n, type: 'node' };
        }
      }
      const hiddenSet = new Set(hiddenArtifactIdsRef.current);
      for (let i = s.sketches.length - 1; i >= 0; i--) {
        const sk = s.sketches[i];
        if (hiddenSet.has(sk.id)) continue;
        const b = sk._bounds || (() => {
          const { w, h } = measureSketchCard(sk);
          return { x: sk.x - w / 2, y: sk.y - h / 2, w, h };
        })();
        if (wx >= b.x - hitPad && wx <= b.x + b.w + hitPad && wy >= b.y - hitPad && wy <= b.y + b.h + hitPad) {
          return { item: sk, type: 'sketch' };
        }
      }
      for (let i = s.stickies.length - 1; i >= 0; i--) {
        const st = s.stickies[i];
        if (hiddenSet.has(st.id)) continue;
        const b = st._bounds || (() => {
          const { w, h } = measureSticky(ctx, st);
          return { x: st.x - w / 2, y: st.y - h / 2, w, h };
        })();
        if (wx >= b.x - hitPad && wx <= b.x + b.w + hitPad && wy >= b.y - hitPad && wy <= b.y + b.h + hitPad) {
          return { item: st, type: 'sticky' };
        }
      }
      return null;
    },
    []
  );

  // Open Inline Editor
  const openInlineEditor = useCallback((item: MindmapNode | YantraStickyNote, type: 'node' | 'sticky') => {
    const canvas = canvasRef.current;
    const rect = canvas?.getBoundingClientRect() || { left: 0, top: 0 };
    const s = stateRef.current;
    s.contextBarHidden = true;
    const sx = rect.left + item.x * s.scale + s.panX;
    const sy = rect.top + item.y * s.scale + s.panY;
    setEditingItem({
      item,
      type,
      left: Math.min(Math.max(sx, 150), window.innerWidth - 150),
      top: Math.min(Math.max(sy, 90), window.innerHeight - 90),
      draft: item.text || '',
    });
    scheduleRender();
    setTimeout(() => {
      editorTextareaRef.current?.focus();
      editorTextareaRef.current?.select();
    }, 10);
  }, [scheduleRender]);

  const commitInlineEditor = useCallback(
    (commit: boolean) => {
      if (!editingItem) return;
      if (commit) {
        const nextText = editingItem.draft.trim() || 'Untitled';
        if (nextText !== editingItem.item.text) {
          pushHistory();
          editingItem.item.text = nextText;
          const ctx = canvasRef.current?.getContext('2d');
          const s = stateRef.current;
          if (ctx && s.layoutMode !== 'manual') {
            applyAutoLayout(ctx, s.nodes, s.palette, s.layoutMode);
          }
          persistState();
        }
      }
      setEditingItem(null);
      scheduleRender();
    },
    [editingItem, persistState, pushHistory, scheduleRender]
  );

  // Open YantraSketchModal
  const openNewSketch = useCallback(() => {
    setOpenDropdown(null);
    setSketchModal({ open: true, editingId: null, initialStrokes: [], initialCaption: '' });
  }, []);

  const openEditSketch = useCallback((sk: YantraSketchCard) => {
    setSketchModal({
      open: true,
      editingId: sk.id,
      initialStrokes: sk.strokes || [],
      initialCaption: sk.caption || '',
    });
  }, []);

  const handleSaveSketch = useCallback(
    (res: { strokes: SketchStroke[]; caption: string; accent: string }) => {
      setSketchModal((prev) => ({ ...prev, open: false }));
      if (!res.strokes.length && !res.caption) return;
      pushHistory();
      const s = stateRef.current;
      if (sketchModal.editingId) {
        const existing = s.sketches.find((x) => x.id === sketchModal.editingId);
        if (existing) {
          existing.strokes = res.strokes;
          existing.caption = res.caption;
          existing.accent = res.accent;
        }
      } else {
        const worldPos = screenToWorld(window.innerWidth / 2 - 140, window.innerHeight / 2 + 120);
        const created = normalizeSketch(
          {
            id: `sketch_${Date.now()}`,
            caption: res.caption,
            x: worldPos.x,
            y: worldPos.y,
            w: 260,
            h: 160,
            accent: res.accent,
            strokes: res.strokes,
          },
          s.sketches.length
        );
        s.sketches.push(created);
        s.selectedId = created.id;
        s.selectedType = 'sketch';
        s.contextBarHidden = true;
      }
      persistState('SKETCH SAVED');
      scheduleRender();
    },
    [persistState, pushHistory, scheduleRender, screenToWorld, sketchModal.editingId]
  );

  // Node / Sticky / Map Actions
  const addChildNode = useCallback(() => {
    setOpenDropdown(null);
    const s = stateRef.current;
    const parent =
      s.selectedType === 'node'
        ? (s.nodes.find((n) => n.id === s.selectedId) || s.nodes[0])
        : s.nodes[0];
    if (!parent) return;
    pushHistory();
    parent.collapsed = false;
    const siblings = s.nodes.filter((n) => n.parentId === parent.id);
    const pal = getPalette(s.palette);
    const child = normalizeNode(
      {
        id: `n_${Date.now()}`,
        parentId: parent.id,
        text: 'New Topic',
        x: parent.x + 250,
        y: parent.y + siblings.length * 72 - 36,
        accent: parent.parentId ? parent.accent : pal.swatches[siblings.length % pal.swatches.length],
        collapsed: false,
      },
      s.nodes.length,
      s.palette
    );
    s.nodes.push(child);
    s.selectedId = child.id;
    s.selectedType = 'node';
    s.contextBarHidden = true;
    const ctx = canvasRef.current?.getContext('2d');
    if (ctx && s.layoutMode !== 'manual') applyAutoLayout(ctx, s.nodes, s.palette, s.layoutMode);
    persistState();
    scheduleRender();
    openInlineEditor(child, 'node');
  }, [openInlineEditor, persistState, pushHistory, scheduleRender]);

  const addSiblingNode = useCallback(() => {
    setOpenDropdown(null);
    const s = stateRef.current;
    if (s.selectedType !== 'node') return addChildNode();
    const curr = s.nodes.find((n) => n.id === s.selectedId);
    if (!curr || !curr.parentId) return addChildNode();
    pushHistory();
    const sib = normalizeNode(
      {
        id: `n_${Date.now()}`,
        parentId: curr.parentId,
        text: 'New Topic',
        x: curr.x,
        y: curr.y + 72,
        accent: curr.accent,
        collapsed: false,
      },
      s.nodes.length,
      s.palette
    );
    s.nodes.push(sib);
    s.selectedId = sib.id;
    s.selectedType = 'node';
    s.contextBarHidden = true;
    const ctx = canvasRef.current?.getContext('2d');
    if (ctx && s.layoutMode !== 'manual') applyAutoLayout(ctx, s.nodes, s.palette, s.layoutMode);
    persistState();
    scheduleRender();
    openInlineEditor(sib, 'node');
  }, [addChildNode, openInlineEditor, persistState, pushHistory, scheduleRender]);

  const addFloatingSticky = useCallback(() => {
    setOpenDropdown(null);
    pushHistory();
    const s = stateRef.current;
    const pal = getPalette(s.palette);
    const pos = screenToWorld(window.innerWidth / 2 - 140, window.innerHeight / 2 - 120);
    const sticky = normalizeSticky(
      {
        id: `sticky_${Date.now()}`,
        text: 'Floating Note',
        x: pos.x,
        y: pos.y,
        accent: pal.amber,
      },
      s.stickies.length
    );
    s.stickies.push(sticky);
    s.selectedId = sticky.id;
    s.selectedType = 'sticky';
    s.contextBarHidden = true;
    persistState();
    scheduleRender();
    openInlineEditor(sticky, 'sticky');
  }, [openInlineEditor, persistState, pushHistory, scheduleRender, screenToWorld]);

  const deleteSelected = useCallback(() => {
    const s = stateRef.current;
    if (s.selectedType === 'sticky') {
      pushHistory();
      s.stickies = s.stickies.filter((x) => x.id !== s.selectedId);
    } else if (s.selectedType === 'sketch') {
      pushHistory();
      s.sketches = s.sketches.filter((x) => x.id !== s.selectedId);
    } else {
      const root = s.nodes.find((n) => !n.parentId);
      if (!s.selectedId || (root && s.selectedId === root.id)) return;
      pushHistory();
      const toRemove = new Set<string>([s.selectedId]);
      let added = true;
      while (added) {
        added = false;
        for (const n of s.nodes) {
          if (n.parentId && toRemove.has(n.parentId) && !toRemove.has(n.id)) {
            toRemove.add(n.id);
            added = true;
          }
        }
      }
      s.nodes = s.nodes.filter((n) => !toRemove.has(n.id));
    }
    const root = s.nodes.find((n) => !n.parentId) || s.nodes[0];
    s.selectedId = root ? root.id : 'root';
    s.selectedType = 'node';
    s.contextBarHidden = true;
    const ctx = canvasRef.current?.getContext('2d');
    if (ctx && s.layoutMode !== 'manual') applyAutoLayout(ctx, s.nodes, s.palette, s.layoutMode);
    persistState();
    scheduleRender();
  }, [persistState, pushHistory, scheduleRender]);

  const toggleFoldSelected = useCallback(() => {
    const s = stateRef.current;
    if (s.selectedType !== 'node') return;
    const node = s.nodes.find((n) => n.id === s.selectedId);
    if (!node) return;
    node.collapsed = !node.collapsed;
    const ctx = canvasRef.current?.getContext('2d');
    if (ctx && s.layoutMode !== 'manual') applyAutoLayout(ctx, s.nodes, s.palette, s.layoutMode);
    persistState();
    scheduleRender();
  }, [persistState, scheduleRender]);

  const startReparent = useCallback(() => {
    setOpenDropdown(null);
    const s = stateRef.current;
    if (s.selectedType !== 'node') return;
    const src = s.nodes.find((n) => n.id === s.selectedId);
    if (!src || !src.parentId) {
      alert('Select a branch node first (the Central Root cannot be moved under a child).');
      return;
    }
    s.reparentSourceId = src.id;
    s.contextBarHidden = true;
    bumpUi();
    scheduleRender();
  }, [bumpUi, scheduleRender]);

  const undo = useCallback(() => {
    if (!historyRef.current.length) return;
    redoRef.current.push(snapshot());
    const prev = JSON.parse(historyRef.current.pop()!) as Partial<MindmapState>;
    const s = stateRef.current;
    s.mapTitle = prev.mapTitle || 'Untitled Mindmap';
    s.mapSubtitle = prev.mapSubtitle || '';
    s.layoutMode = prev.layoutMode || 'manual';
    s.nodes = (prev.nodes || []).map((n, i) => normalizeNode(n, i, s.palette));
    s.stickies = (prev.stickies || []).map((st, i) => normalizeSticky(st, i));
    s.sketches = (prev.sketches || []).map((sk, i) => normalizeSketch(sk, i));
    persistState('UNDO');
    scheduleRender();
  }, [persistState, scheduleRender]);

  const redo = useCallback(() => {
    if (!redoRef.current.length) return;
    historyRef.current.push(snapshot());
    const next = JSON.parse(redoRef.current.pop()!) as Partial<MindmapState>;
    const s = stateRef.current;
    s.mapTitle = next.mapTitle || 'Untitled Mindmap';
    s.mapSubtitle = next.mapSubtitle || '';
    s.layoutMode = next.layoutMode || 'manual';
    s.nodes = (next.nodes || []).map((n, i) => normalizeNode(n, i, s.palette));
    s.stickies = (next.stickies || []).map((st, i) => normalizeSticky(st, i));
    s.sketches = (next.sketches || []).map((sk, i) => normalizeSketch(sk, i));
    persistState('REDO');
    scheduleRender();
  }, [persistState, scheduleRender]);

  const selectLayoutMode = useCallback(
    (mode: LayoutMode) => {
      setOpenDropdown(null);
      const s = stateRef.current;
      s.layoutMode = mode;
      const ctx = canvasRef.current?.getContext('2d');
      if (ctx && mode !== 'manual') {
        pushHistory();
        applyAutoLayout(ctx, s.nodes, s.palette, mode);
        fitMapToViewport();
      }
      persistState(`LAYOUT: ${mode.toUpperCase()}`);
      scheduleRender();
    },
    [fitMapToViewport, persistState, pushHistory, scheduleRender]
  );

  const runTidyNow = useCallback(() => {
    setOpenDropdown(null);
    const s = stateRef.current;
    const mode = s.layoutMode === 'manual' ? 'radial' : s.layoutMode;
    const ctx = canvasRef.current?.getContext('2d');
    if (ctx) {
      pushHistory();
      applyAutoLayout(ctx, s.nodes, s.palette, mode);
      fitMapToViewport();
      persistState(`TIDY (${mode.toUpperCase()})`);
    }
  }, [fitMapToViewport, persistState, pushHistory]);

  const changePalette = useCallback(
    (key: PaletteKey) => {
      const s = stateRef.current;
      s.palette = key;
      applyPaletteToDom(key);
      persistState(`THEME: ${PALETTES[key].name}`);
      scheduleRender();
    },
    [persistState, scheduleRender]
  );

  const updateSelectedStyle = useCallback(
    (updater: (item: MindmapNode | YantraStickyNote) => void) => {
      const s = stateRef.current;
      const sel = getSelectedItem();
      if (!sel || s.selectedType === 'sketch') return;
      pushHistory();
      updater(sel as MindmapNode | YantraStickyNote);
      persistState();
      scheduleRender();
    },
    [getSelectedItem, persistState, pushHistory, scheduleRender]
  );

  const saveLocalMM = useCallback(() => {
    setOpenDropdown(null);
    persistState();
    archiveToRecents();
    const s = stateRef.current;
    const xml = serializeMMWithHidden(s, hiddenArtifactIdsRef.current);
    const filename = `${getRootSlug(s)}.mm`;
    downloadFile(xml, filename, 'application/xml');
    setSyncStatus(`SAVED LOCAL: ${filename}`);
  }, [archiveToRecents, persistState]);

  const startBlankMap = useCallback(() => {
    archiveToRecents();
    historyRef.current = [];
    redoRef.current = [];
    const s = stateRef.current;
    s.mapId = `map_${Date.now()}`;
    s.mapTitle = 'Untitled Mindmap';
    s.mapSubtitle = 'Spatial Overview & Key Relationships';
    s.layoutMode = 'manual';
    s.nodes = createDefaultNodes(s.palette);
    s.stickies = [];
    s.sketches = [];
    s.selectedId = 'root';
    s.selectedType = 'node';
    s.contextBarHidden = true;
    s.cloudFileId = null;
    s.cloudFileName = null;
    s.panX = window.innerWidth / 2;
    s.panY = window.innerHeight / 2;
    s.scale = 1;
    updateHiddenArtifacts([]);
    setHiddenTrayOpen(false);
    setDetailPopoverNodeId(null);
    const freshMM = serializeMMWithHidden(s, []);
    const freshTabs: WorkbookTab[] = [{ id: s.mapId, title: s.mapTitle, mm: freshMM }];
    setWorkbookTabs(freshTabs);
    setActiveTabId(s.mapId);
    try {
      localStorage.setItem(STORAGE_KEY_WORKBOOK, JSON.stringify(freshTabs));
    } catch {
      // ignore
    }
    setCloseModalOpen(false);
    persistState('NEW WORKSPACE');
    scheduleRender();
  }, [archiveToRecents, persistState, scheduleRender, updateHiddenArtifacts]);

  const openCloseSwitchModal = useCallback(() => {
    setOpenDropdown(null);
    archiveToRecents();
    try {
      setRecentMaps(JSON.parse(localStorage.getItem(STORAGE_KEY_RECENTS) || '[]') as RecentMapEntry[]);
    } catch {
      setRecentMaps([]);
    }
    setCloseModalOpen(true);
  }, [archiveToRecents]);

  const loadMindmapText = useCallback(
    (
      text: string,
      fileName: string,
      cloudMeta?: { fileId: string; provider: CloudProviderId }
    ) => {
      archiveToRecents();
      pushHistory();
      const s = stateRef.current;
      if (fileName.endsWith('.json')) {
        const parsed = JSON.parse(text) as Partial<MindmapState>;
        if (parsed.palette && parsed.palette in PALETTES) {
          s.palette = parsed.palette;
          applyPaletteToDom(s.palette);
        }
        if (parsed.nodes) s.nodes = parsed.nodes.map((n, i) => normalizeNode(n, i, s.palette));
        if (parsed.stickies) s.stickies = parsed.stickies.map((st, i) => normalizeSticky(st, i));
        if (parsed.sketches) s.sketches = parsed.sketches.map((sk, i) => normalizeSketch(sk, i));
        if (parsed.mapTitle) s.mapTitle = parsed.mapTitle;
        if (parsed.mapSubtitle !== undefined) s.mapSubtitle = parsed.mapSubtitle;
      } else {
        const parsed = parseMMString(text, s.palette);
        if (!parsed) throw new Error('Could not parse mindmap XML.');
        s.nodes = parsed.nodes;
        s.stickies = parsed.stickies;
        s.sketches = parsed.sketches;
        s.mapTitle = parsed.mapTitle;
        s.mapSubtitle = parsed.mapSubtitle;
        if (parsed.layoutMode) s.layoutMode = parsed.layoutMode;
        if (parsed.palette) {
          s.palette = parsed.palette;
          applyPaletteToDom(s.palette);
        }
        const ctx = canvasRef.current?.getContext('2d');
        if (ctx && !parsed.hasManualCoords) {
          applyAutoLayout(ctx, s.nodes, s.palette, 'radial');
        }
      }
      const restoredHidden = fileName.endsWith('.json') ? [] : extractHiddenIdsFromMM(text);
      updateHiddenArtifacts(restoredHidden);
      setHiddenTrayOpen(false);
      setDetailPopoverNodeId(null);
      const root = s.nodes.find((n) => !n.parentId) || s.nodes[0];
      s.selectedId = root ? root.id : 'root';
      s.selectedType = 'node';
      s.contextBarHidden = true;
      s.cloudFileId = cloudMeta ? cloudMeta.fileId : null;
      s.cloudFileName = fileName;
      s.cloudProvider = cloudMeta ? cloudMeta.provider : null;
      setEditingItem(null);
      persistState(`LOADED: ${fileName}`);
      fitMapToViewport();
    },
    [archiveToRecents, fitMapToViewport, persistState, pushHistory]
  );

  // Cloud Vault Modal Operations (Google Drive + OneDrive)
  const refreshCloudFolder = useCallback(async (provider: CloudProviderId, folderId: string) => {
    setCloudLoading(true);
    setCloudError(null);
    try {
      const { folders, files } = await listCloudFolder(provider, folderId);
      setCloudFolders(folders);
      setCloudFiles(files);
    } catch (err) {
      setCloudError(err instanceof Error ? err.message : 'Cloud error');
    } finally {
      setCloudLoading(false);
    }
  }, []);

  const openCloudVaultModal = useCallback(() => {
    setOpenDropdown(null);
    const activeProv = getActiveCloudProvider();
    if (!activeProv) {
      // User is in Offline mode — take them back to Yantra AuthGatePanel to sign in
      setOfflineMode(false);
      setAuthReady(false);
      return;
    }
    setCloudProvider(activeProv);
    const rootName = activeProv === 'google-drive' ? 'My Drive (Root)' : 'OneDrive (Root)';
    setCloudFolderStack([{ id: 'root', name: rootName }]);
    const s = stateRef.current;
    setCloudFilename(
      s.cloudFileName
        ? s.cloudFileName.replace(/\.(mandala\.json|sutramandal\.json|json|mm|opml)$/i, '')
        : getRootSlug(s)
    );
    setCloudModalOpen(true);
    void refreshCloudFolder(activeProv, 'root');
  }, [refreshCloudFolder]);

  const handleSaveToCloud = useCallback(
    async (asNew: boolean) => {
      const s = stateRef.current;
      const folderId = cloudFolderStack[cloudFolderStack.length - 1]?.id || 'root';
      const targetName = cloudFilename.trim() || getRootSlug(s);
      setCloudLoading(true);
      setCloudError(null);
      try {
        const xml = serializeMMWithHidden(s, hiddenArtifactIdsRef.current);
        const saved = await saveCloudMindmap(
          cloudProvider,
          folderId,
          targetName,
          xml,
          asNew ? null : s.cloudFileId
        );
        s.cloudFileId = saved.id;
        s.cloudFileName = saved.name;
        s.cloudProvider = cloudProvider;
        persistState(`SAVED TO CLOUD: ${saved.name}`);
        setCloudDirty(false);
        await refreshCloudFolder(cloudProvider, folderId);
      } catch (err) {
        setCloudError(err instanceof Error ? err.message : 'Could not save to cloud.');
      } finally {
        setCloudLoading(false);
      }
    },
    [cloudFilename, cloudFolderStack, cloudProvider, persistState, refreshCloudFolder]
  );

  const handleLoadFromCloud = useCallback(
    async (file: CloudFileItem) => {
      setCloudLoading(true);
      setCloudError(null);
      try {
        const text = await loadCloudMindmap(cloudProvider, file.id);
        loadMindmapText(text, file.name, { fileId: file.id, provider: cloudProvider });
        setCloudModalOpen(false);
      } catch (err) {
        setCloudError(err instanceof Error ? err.message : 'Could not open cloud file.');
      } finally {
        setCloudLoading(false);
      }
    },
    [cloudProvider, loadMindmapText]
  );

  const handleCreateCloudFolder = useCallback(async () => {
    const folderName = window.prompt('New folder name:', 'Mandala');
    if (!folderName?.trim()) return;
    const parentId = cloudFolderStack[cloudFolderStack.length - 1]?.id || 'root';
    setCloudLoading(true);
    setCloudError(null);
    try {
      const created = await createCloudFolder(cloudProvider, parentId, folderName.trim());
      setCloudFolderStack((prev) => [...prev, created]);
      await refreshCloudFolder(cloudProvider, created.id);
    } catch (err) {
      setCloudError(err instanceof Error ? err.message : 'Could not create folder.');
    } finally {
      setCloudLoading(false);
    }
  }, [cloudFolderStack, cloudProvider, refreshCloudFolder]);

  // Workbook Tab Switching & Per-Tab Closing
  const switchWorkbookTab = useCallback(
    (tab: WorkbookTab) => {
      const s = stateRef.current;
      // Save current tab (including its hidden stickies/sketches) before switching
      const currentMM = serializeMMWithHidden(s, hiddenArtifactIdsRef.current);
      setWorkbookTabs((prev) => {
        const next = prev.map((t) =>
          t.id === s.mapId ? { ...t, title: s.mapTitle || t.title, mm: currentMM } : t
        );
        try {
          localStorage.setItem(STORAGE_KEY_WORKBOOK, JSON.stringify(next));
        } catch {
          // ignore
        }
        return next;
      });
      const parsed = parseMMString(tab.mm, s.palette);
      if (parsed) {
        s.mapId = tab.id;
        s.nodes = parsed.nodes;
        s.stickies = parsed.stickies;
        s.sketches = parsed.sketches;
        s.mapTitle = parsed.mapTitle || tab.title;
        s.mapSubtitle = parsed.mapSubtitle;
        if (parsed.layoutMode) s.layoutMode = parsed.layoutMode;
        const root = s.nodes.find((n) => !n.parentId) || s.nodes[0];
        s.selectedId = root ? root.id : 'root';
        s.selectedType = 'node';
        s.contextBarHidden = true;
        s.cloudFileId = tab.cloudFileId || null;
        s.cloudFileName = tab.cloudFileName || null;
        updateHiddenArtifacts(extractHiddenIdsFromMM(tab.mm));
        setHiddenTrayOpen(false);
        setActiveTabId(tab.id);
        setDetailPopoverNodeId(null);
        fitMapToViewport();
      }
    },
    [fitMapToViewport, updateHiddenArtifacts]
  );

  const closeWorkbookTab = useCallback(
    (tabId: string) => {
      if (workbookTabs.length <= 1) {
        startBlankMap();
        return;
      }
      const idx = workbookTabs.findIndex((t) => t.id === tabId);
      const remaining = workbookTabs.filter((t) => t.id !== tabId);
      setWorkbookTabs(remaining);
      try {
        localStorage.setItem(STORAGE_KEY_WORKBOOK, JSON.stringify(remaining));
      } catch {
        // ignore
      }
      if (activeTabId === tabId && remaining.length > 0) {
        const fallback = remaining[Math.max(0, idx - 1)] || remaining[0];
        const s = stateRef.current;
        const parsed = parseMMString(fallback.mm, s.palette);
        if (parsed) {
          s.mapId = fallback.id;
          s.nodes = parsed.nodes;
          s.stickies = parsed.stickies;
          s.sketches = parsed.sketches;
          s.mapTitle = parsed.mapTitle || fallback.title;
          s.mapSubtitle = parsed.mapSubtitle;
          if (parsed.layoutMode) s.layoutMode = parsed.layoutMode;
          const root = s.nodes.find((n) => !n.parentId) || s.nodes[0];
          s.selectedId = root ? root.id : 'root';
          s.selectedType = 'node';
          s.contextBarHidden = true;
          s.cloudFileId = fallback.cloudFileId || null;
          s.cloudFileName = fallback.cloudFileName || null;
          updateHiddenArtifacts(extractHiddenIdsFromMM(fallback.mm));
          setHiddenTrayOpen(false);
          setActiveTabId(fallback.id);
          setDetailPopoverNodeId(null);
          fitMapToViewport();
        }
      }
    },
    [activeTabId, fitMapToViewport, startBlankMap, updateHiddenArtifacts, workbookTabs]
  );

  const addNewWorkbookTab = useCallback(() => {
    const s = stateRef.current;
    const newId = `tab_${Date.now()}`;
    const blankNodes = createDefaultNodes(s.palette);
    const blankState: MindmapState = {
      ...s,
      mapId: newId,
      mapTitle: `Map ${workbookTabs.length + 1}`,
      nodes: blankNodes,
      stickies: [],
      sketches: [],
      cloudFileId: null,
      cloudFileName: null,
    };
    const mm = serializeMMWithHidden(blankState, []);
    const newTab: WorkbookTab = { id: newId, title: blankState.mapTitle, mm };
    setWorkbookTabs((prev) => {
      const next = [...prev, newTab];
      try {
        localStorage.setItem(STORAGE_KEY_WORKBOOK, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
    switchWorkbookTab(newTab);
  }, [switchWorkbookTab, workbookTabs.length]);

  const handleSaveVaultKey = useCallback(async () => {
    const key = vaultKeyInput.trim();
    if (!key) {
      setDocAiError('Please paste an API key (OpenRouter, Gemini, Claude, or OpenAI).');
      return;
    }
    setVaultBusy(true);
    setDocAiError(null);
    try {
      const cfg: VaultKeyConfig = {
        provider: vaultProviderInput || inferProviderFromKey(key),
        apiKey: key,
      };
      await saveLocalEncryptedVault(cfg);
      setVaultConfig(cfg);
      setVaultKeyInput('');
      setVaultSetupOpen(false);
    } catch (err) {
      setDocAiError(err instanceof Error ? err.message : 'Could not save encrypted key.');
    } finally {
      setVaultBusy(false);
    }
  }, [vaultKeyInput, vaultProviderInput]);

  const handleUnlockCloudVault = useCallback(async () => {
    setVaultBusy(true);
    setDocAiError(null);
    try {
      const cfg = await loadKeyFromCloudYantraVault(vaultPassphrase);
      if (cfg) {
        await saveLocalEncryptedVault(cfg);
        setVaultConfig(cfg);
        setVaultPassphrase('');
        setVaultSetupOpen(false);
      }
    } catch (err) {
      setDocAiError(err instanceof Error ? err.message : 'Could not unlock Cloud Yantra Vault.');
    } finally {
      setVaultBusy(false);
    }
  }, [vaultPassphrase]);

  // Pass 1: Online-Only AI Semantic Scan via Vault + Kosh
  const handleScanDocument = useCallback(async () => {
    setDocAiError(null);
    if (!isOnline) {
      setDocAiError('Internet connection required for the AI model to analyze documents.');
      return;
    }
    if (!docSourceText.trim()) {
      setDocAiError('Upload a document or paste text first.');
      return;
    }
    if (!vaultConfig) {
      setVaultSetupOpen(true);
      setDocAiError('Connect your Yantra Vault or enter an API key to run the AI model.');
      return;
    }
    setDocBusy('Starting AI semantic scan…');
    try {
      const found = await aiScanDocumentForTopics(
        docSourceText,
        docTopicQuery,
        selectedKoshModel,
        vaultConfig,
        (msg) => setDocBusy(msg)
      );
      setDocMatches(found);
      setDocStep('confirm');
      if (!found.length) {
        setDocAiError('The AI model did not find sections matching that description. Try broadening your request.');
      }
    } catch (err) {
      setDocAiError(err instanceof Error ? err.message : 'AI scan failed.');
    } finally {
      setDocBusy(null);
    }
  }, [docSourceText, docTopicQuery, isOnline, selectedKoshModel, vaultConfig]);

  // Pass 2: Online-Only AI Content Tree -> Smart Mindmap (with Summarized Descriptions & Page References)
  const handleRunDocImport = useCallback(async () => {
    setDocAiError(null);
    if (!isOnline) {
      setDocAiError('Internet connection required for the AI model to analyze documents.');
      return;
    }
    if (!vaultConfig) {
      setVaultSetupOpen(true);
      setDocAiError('Connect your Yantra Vault or enter an API key to build the AI mindmap.');
      return;
    }
    const confirmed = docMatches.filter((m) => m.confirmed);
    if (!confirmed.length) {
      setDocAiError('Select at least one confirmed section to build.');
      return;
    }

    const s = stateRef.current;
    const ctx = canvasRef.current?.getContext('2d');
    setDocBusy('AI synthesizing conceptual content tree…');

    try {
      if (docTargetMode === 'tabs') {
        const grouped = new Map<string, ScannedSectionMatch[]>();
        for (const m of confirmed) {
          const list = grouped.get(m.queryTopic) || [];
          list.push(m);
          grouped.set(m.queryTopic, list);
        }
        const createdTabs: WorkbookTab[] = [];
        let tabIdx = 0;
        for (const [topic, items] of grouped.entries()) {
          tabIdx += 1;
          setDocBusy(`AI building map ${tabIdx} of ${grouped.size}: "${topic}"…`);
          const nodes = await aiBuildSmartTree(
            topic,
            items,
            selectedKoshModel,
            vaultConfig,
            s.palette,
            docAutoFold
          );
          if (ctx) applyAutoLayout(ctx, nodes, s.palette, 'radial');
          const tabId = `tab_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          const tabState: MindmapState = {
            ...s,
            mapId: tabId,
            mapTitle: topic,
            mapSubtitle: `AI Extracted (${nodes.length} nodes)`,
            layoutMode: 'radial',
            nodes,
            stickies: [],
            sketches: [],
            cloudFileId: null,
            cloudFileName: null,
          };
          createdTabs.push({ id: tabId, title: topic, mm: serializeMMWithHidden(tabState, []) });
        }

        if (createdTabs.length > 0) {
          setWorkbookTabs((prev) => {
            const next = [...prev, ...createdTabs];
            try {
              localStorage.setItem(STORAGE_KEY_WORKBOOK, JSON.stringify(next));
            } catch {
              // ignore
            }
            return next;
          });
          setDocModalOpen(false);
          setDocStep('input');
          switchWorkbookTab(createdTabs[0]);
          setSyncStatus(`AI BUILT ${createdTabs.length} WORKBOOK TAB(S)`);
          return;
        }
      }

      // Single-map mode (Replace Map or Attach to Selected Node)
      const rootTopic =
        docTopicQuery.trim().split(/[,\n]+/)[0]?.trim() ||
        confirmed[0].queryTopic ||
        'Document Summary';
      const generated = await aiBuildSmartTree(
        rootTopic,
        confirmed,
        selectedKoshModel,
        vaultConfig,
        s.palette,
        docAutoFold
      );
      pushHistory();
      if (docTargetMode === 'attach' && s.selectedType === 'node' && s.selectedId) {
        const parent = s.nodes.find((n) => n.id === s.selectedId) || s.nodes[0];
        parent.collapsed = false;
        const prefix = `att_${Date.now()}_`;
        for (const gn of generated) {
          gn.id = prefix + gn.id;
          gn.parentId = gn.parentId ? prefix + gn.parentId : parent.id;
          if (gn.parentId === parent.id) gn.fillMode = 'outline';
        }
        s.nodes.push(...generated);
      } else {
        archiveToRecents();
        s.mapId = `map_${Date.now()}`;
        s.nodes = generated;
        s.stickies = [];
        s.sketches = [];
        s.mapTitle = generated[0].text;
        s.mapSubtitle = `AI Extracted (${generated.length} nodes)`;
        s.selectedId = generated[0].id;
        s.selectedType = 'node';
        s.cloudFileId = null;
        s.cloudFileName = null;
        updateHiddenArtifacts([]);
      }
      s.layoutMode = 'radial';
      if (ctx) applyAutoLayout(ctx, s.nodes, s.palette, 'radial');
      setDocModalOpen(false);
      setDocStep('input');
      persistState(`AI BUILT (${generated.length} NODES)`);
      fitMapToViewport();
    } catch (err) {
      setDocAiError(err instanceof Error ? err.message : 'AI map generation failed.');
    } finally {
      setDocBusy(null);
    }
  }, [
    archiveToRecents,
    docAutoFold,
    docMatches,
    docTargetMode,
    docTopicQuery,
    fitMapToViewport,
    isOnline,
    persistState,
    pushHistory,
    selectedKoshModel,
    switchWorkbookTab,
    updateHiddenArtifacts,
    vaultConfig,
  ]);

  // Pointer & Gesture Event Handlers (Strict Node vs Pan vs Multitouch + Long-Press)
  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    setOpenDropdown(null);

    if (e.isPrimary) {
      activePointersRef.current.clear();
      pinchRef.current.unlocked = false;
      activePrimaryPointerRef.current = e.pointerId;
    }
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }

    if (activePointersRef.current.size >= 2) {
      clearLongPress();
      longPressTriggeredRef.current = false;
      interactionModeRef.current = 'multitouch';
      candidateRef.current = null;
      dragSubtreeRef.current = [];
      isDraggingRef.current = false;
      tapRef.current = { time: 0, id: null };
      const pts = Array.from(activePointersRef.current.values());
      pinchRef.current = {
        dist: Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1,
        scale: stateRef.current.scale,
        unlocked: false,
      };
      lastPanRef.current = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
      return;
    }

    if (editingItem) commitInlineEditor(true);
    downScreenRef.current = { x: e.clientX, y: e.clientY };
    lastPanRef.current = { x: e.clientX, y: e.clientY };

    const world = screenToWorld(e.clientX, e.clientY);
    const hit = findItemAt(world.x, world.y);
    const s = stateRef.current;

    if (s.reparentSourceId) {
      if (hit && hit.type === 'node') {
        const src = s.nodes.find((n) => n.id === s.reparentSourceId);
        const target = hit.item as MindmapNode;
        if (src && src.id !== target.id && !isDescendantOf(s.nodes, target.id, src.id)) {
          pushHistory();
          src.parentId = target.id;
          target.collapsed = false;
          s.selectedId = src.id;
          const ctx = canvasRef.current?.getContext('2d');
          if (ctx && s.layoutMode !== 'manual') applyAutoLayout(ctx, s.nodes, s.palette, s.layoutMode);
          persistState(`LINKED TO: ${target.text.slice(0, 18)}`);
        }
      }
      s.reparentSourceId = null;
      interactionModeRef.current = 'idle';
      bumpUi();
      scheduleRender();
      return;
    }

    if (hit) {
      interactionModeRef.current = 'node';
      const now = Date.now();
      s.selectedId = hit.item.id;
      s.selectedType = hit.type;
      s.contextBarHidden = true;
      longPressTriggeredRef.current = false;
      clearLongPress();

      if (tapRef.current.id === hit.item.id && now - tapRef.current.time < 420) {
        tapRef.current = { time: 0, id: null };
        interactionModeRef.current = 'idle';
        candidateRef.current = null;
        isDraggingRef.current = false;
        bumpUi();
        scheduleRender();
        if (hit.type === 'sketch') openEditSketch(hit.item as YantraSketchCard);
        else openInlineEditor(hit.item as MindmapNode | YantraStickyNote, hit.type);
        return;
      }

      tapRef.current = { time: now, id: hit.item.id };
      candidateRef.current = hit;
      dragSubtreeRef.current = hit.type === 'node' && !e.altKey ? getDescendantNodes(s.nodes, hit.item.id) : [];
      isDraggingRef.current = false;
      offsetWorldRef.current = { x: world.x - hit.item.x, y: world.y - hit.item.y };

      longPressTimerRef.current = window.setTimeout(() => {
        if (interactionModeRef.current === 'node' && candidateRef.current?.item === hit.item && !isDraggingRef.current) {
          longPressTriggeredRef.current = true;
          stateRef.current.contextBarHidden = false;
          if (navigator.vibrate) {
            try {
              navigator.vibrate(15);
            } catch {
              // ignore
            }
          }
          bumpUi();
          scheduleRender();
        }
      }, 420);

      bumpUi();
      scheduleRender();
    } else {
      clearLongPress();
      longPressTriggeredRef.current = false;
      interactionModeRef.current = 'pan';
      candidateRef.current = null;
      dragSubtreeRef.current = [];
      isDraggingRef.current = false;
      tapRef.current = { time: 0, id: null };
      s.contextBarHidden = true;
      bumpUi();
      scheduleRender();
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (activePointersRef.current.has(e.pointerId)) {
      activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }

    const s = stateRef.current;

    if (interactionModeRef.current === 'multitouch' && activePointersRef.current.size >= 2) {
      const pts = Array.from(activePointersRef.current.values());
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;

      if (!pinchRef.current.unlocked && Math.abs(dist - pinchRef.current.dist) > 18) {
        pinchRef.current.unlocked = true;
        pinchRef.current.dist = dist;
        pinchRef.current.scale = s.scale;
      }

      const rect = e.currentTarget.getBoundingClientRect();
      const relMidX = midX - rect.left;
      const relMidY = midY - rect.top;

      if (pinchRef.current.unlocked) {
        const targetScale = Math.min(Math.max(pinchRef.current.scale * (dist / pinchRef.current.dist), 0.25), 3.0);
        s.panX = relMidX - (relMidX - s.panX) * (targetScale / s.scale) + (midX - lastPanRef.current.x);
        s.panY = relMidY - (relMidY - s.panY) * (targetScale / s.scale) + (midY - lastPanRef.current.y);
        s.scale = targetScale;
      } else {
        s.panX += midX - lastPanRef.current.x;
        s.panY += midY - lastPanRef.current.y;
      }
      lastPanRef.current = { x: midX, y: midY };
      scheduleRender();
      return;
    }

    if (
      interactionModeRef.current === 'node' &&
      candidateRef.current &&
      e.pointerId === activePrimaryPointerRef.current
    ) {
      if (longPressTriggeredRef.current) return;
      const dx = e.clientX - downScreenRef.current.x;
      const dy = e.clientY - downScreenRef.current.y;
      if (!isDraggingRef.current && Math.hypot(dx, dy) > 6) {
        clearLongPress();
        pushHistory();
        isDraggingRef.current = true;
        s.contextBarHidden = true;
      }
      if (isDraggingRef.current) {
        const world = screenToWorld(e.clientX, e.clientY);
        const item = candidateRef.current.item;
        const nextX = world.x - offsetWorldRef.current.x;
        const nextY = world.y - offsetWorldRef.current.y;
        const deltaX = nextX - item.x;
        const deltaY = nextY - item.y;
        item.x = nextX;
        item.y = nextY;
        for (const child of dragSubtreeRef.current) {
          child.x += deltaX;
          child.y += deltaY;
        }
        scheduleRender();
      }
      return;
    }

    if (interactionModeRef.current === 'pan' && e.pointerId === activePrimaryPointerRef.current) {
      s.panX += e.clientX - lastPanRef.current.x;
      s.panY += e.clientY - lastPanRef.current.y;
      lastPanRef.current = { x: e.clientX, y: e.clientY };
      scheduleRender();
      return;
    }

    if (interactionModeRef.current === 'idle' && e.pointerType === 'mouse' && containerRef.current) {
      const world = screenToWorld(e.clientX, e.clientY);
      containerRef.current.style.cursor = findItemAt(world.x, world.y) ? 'pointer' : 'grab';
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    clearLongPress();
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    activePointersRef.current.delete(e.pointerId);

    if (e.pointerId === activePrimaryPointerRef.current || activePointersRef.current.size === 0) {
      activePointersRef.current.clear();
      if (interactionModeRef.current === 'node' && candidateRef.current && isDraggingRef.current) {
        persistState();
      }
      interactionModeRef.current = 'idle';
      activePrimaryPointerRef.current = null;
      longPressTriggeredRef.current = false;
      candidateRef.current = null;
      dragSubtreeRef.current = [];
      isDraggingRef.current = false;
      bumpUi();
      scheduleRender();
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    const factor = e.deltaY < 0 ? 1.08 : 0.92;
    const rect = e.currentTarget.getBoundingClientRect();
    const cx = e.clientX - rect.left;
    const cy = e.clientY - rect.top;
    const s = stateRef.current;
    const nextScale = Math.min(Math.max(s.scale * factor, 0.25), 3.0);
    s.panX = cx - (cx - s.panX) * (nextScale / s.scale);
    s.panY = cy - (cy - s.panY) * (nextScale / s.scale);
    s.scale = nextScale;
    scheduleRender();
    bumpUi();
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    clearLongPress();
    const world = screenToWorld(e.clientX, e.clientY);
    const hit = findItemAt(world.x, world.y);
    const s = stateRef.current;
    if (hit) {
      s.selectedId = hit.item.id;
      s.selectedType = hit.type;
      s.contextBarHidden = false;
    } else {
      s.contextBarHidden = true;
    }
    bumpUi();
    scheduleRender();
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const world = screenToWorld(e.clientX, e.clientY);
    const hit = findItemAt(world.x, world.y);
    if (!hit) return;
    const s = stateRef.current;
    s.selectedId = hit.item.id;
    s.selectedType = hit.type;
    if (hit.type === 'sketch') openEditSketch(hit.item as YantraSketchCard);
    else openInlineEditor(hit.item as MindmapNode | YantraStickyNote, hit.type);
  };

  // Keyboard shortcuts
  useEffect(() => {
    if (!authReady && !offlineMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = document.activeElement?.tagName;
      if (editingItem || tag === 'INPUT' || tag === 'TEXTAREA' || cloudModalOpen || docModalOpen || closeModalOpen || sketchModal.open) {
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveLocalMM(); }
      else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); }
      else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
      else if (e.key === 'Tab') { e.preventDefault(); addChildNode(); }
      else if (e.key === 'Enter') { e.preventDefault(); addSiblingNode(); }
      else if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); deleteSelected(); }
      else if (e.key === 'Escape') {
        stateRef.current.reparentSourceId = null;
        stateRef.current.contextBarHidden = true;
        bumpUi();
        scheduleRender();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    addChildNode,
    addSiblingNode,
    authReady,
    bumpUi,
    closeModalOpen,
    cloudModalOpen,
    deleteSelected,
    docModalOpen,
    editingItem,
    offlineMode,
    redo,
    saveLocalMM,
    scheduleRender,
    sketchModal.open,
    undo,
  ]);

  // 1. Show Yantra Startup Credentials Screen until signed in or Offline chosen
  if (!authReady && !offlineMode) {
    return (
      <div className="auth-gate-shell">
        <AuthGatePanel
          auth={yantraAuth}
          appTitle="Mandala"
          appSubtitle="Contemplative Spatial Thinking"
          brandIcon={<MandalaSealIcon size={44} />}
          onAuthenticated={() => {
            setOfflineMode(false);
            setAuthReady(true);
          }}
          onContinueOffline={() => {
            setOfflineMode(true);
            setAuthReady(false);
          }}
        />
      </div>
    );
  }

  const s = stateRef.current;
  const pal = getPalette(s.palette);
  const selected = getSelectedItem();
  const session = yantraAuth.getSession();
  const activeCloudProv = getActiveCloudProvider();

  // Compute Floating Context Bar Position (only when revealed via long-press or right-click)
  let ctxBarStyle: React.CSSProperties | null = null;
  if (selected && !s.contextBarHidden && !editingItem && !s.reparentSourceId) {
    const rect = canvasRef.current?.getBoundingClientRect() || { left: 0, top: 0 };
    const b = selected._bounds;
    const h = b ? b.h : 48;
    const sx = rect.left + selected.x * s.scale + s.panX;
    const sy = rect.top + (selected.y - h / 2) * s.scale + s.panY - 10;
    ctxBarStyle = {
      left: `${Math.min(Math.max(sx, 170), window.innerWidth - 170)}px`,
      top: `${Math.max(sy, 78)}px`,
    };
  }

  const selectedNode = s.selectedType === 'node' ? (selected as MindmapNode | null) : null;
  const selectedStylable = s.selectedType !== 'sketch' ? (selected as MindmapNode | YantraStickyNote | null) : null;

  return (
    <>
      {/* Single-Row Clean Topbar */}
      <header className="topbar" onClick={(e) => e.stopPropagation()}>
        <div className="brand-cluster">
          <MandalaSealIcon size={28} />
          <span className="brand-title">Mandala</span>
          <div className="inline-title-wrap">
            <input
              type="text"
              value={s.mapTitle}
              placeholder="Map title..."
              onChange={(e) => {
                s.mapTitle = e.target.value;
                persistState();
              }}
            />
          </div>
        </div>

        <div className="toolbar-actions">
          {/* File Menu */}
          <div className="dropdown">
            <button
              className="btn"
              onClick={() => setOpenDropdown(openDropdown === 'file' ? null : 'file')}
            >
              File ▾
            </button>
            {openDropdown === 'file' && (
              <div className="dropdown-menu">
                <button className="dropdown-item" onClick={() => { setOpenDropdown(null); if (window.confirm('Start a new map? Current map is archived in Recents.')) startBlankMap(); }}>
                  <span>New Map</span><span>New</span>
                </button>
                <button className="dropdown-item" onClick={() => { setOpenDropdown(null); fileInputRef.current?.click(); }}>
                  <span>Open Local File…</span><span>.mm / .json</span>
                </button>
                <button className="dropdown-item" onClick={saveLocalMM}>
                  <span>Save Local</span><span>Ctrl+S</span>
                </button>
                <button className="dropdown-item" onClick={openCloseSwitchModal}>
                  <span>Close Map</span><span>Close</span>
                </button>
                <button className="dropdown-item" onClick={openCloseSwitchModal}>
                  <span>Switch / Recent Maps</span><span>Hub</span>
                </button>
                <div className="dropdown-divider" />
                <button className="dropdown-item" onClick={() => { setOpenDropdown(null); setDocModalOpen(true); }}>
                  <span>Import Document…</span><span>PDF / DOCX</span>
                </button>
                <button className="dropdown-item" onClick={openCloudVaultModal}>
                  <span>Cloud Vault ({activeCloudProv === 'onedrive' ? 'OneDrive' : 'Drive'})</span><span>.mm</span>
                </button>
              </div>
            )}
          </div>

          <button className="btn btn-ink" onClick={openCloudVaultModal}>
            ☁ {activeCloudProv === 'onedrive' ? 'OneDrive' : activeCloudProv === 'google-drive' ? 'Drive' : 'Sign In'}
          </button>

          {/* Insert Menu */}
          <div className="dropdown">
            <button
              className="btn"
              onClick={() => setOpenDropdown(openDropdown === 'insert' ? null : 'insert')}
            >
              + Insert ▾
            </button>
            {openDropdown === 'insert' && (
              <div className="dropdown-menu">
                <button className="dropdown-item" onClick={addChildNode}><span>Add Child Node</span><span>Tab</span></button>
                <button className="dropdown-item" onClick={addSiblingNode}><span>Add Sibling Node</span><span>Enter</span></button>
                <div className="dropdown-divider" />
                <button className="dropdown-item" onClick={addFloatingSticky}><span>Floating Sticky Note</span><span>Note</span></button>
                <button className="dropdown-item" onClick={openNewSketch}><span>Freehand Sketch (Pencil)</span><span>Draw</span></button>
                <div className="dropdown-divider" />
                <button className="dropdown-item" onClick={() => { setOpenDropdown(null); setNotePanelOpen((o) => !o); }}><span>Node Notes Drawer</span><span>Prose</span></button>
                <button className="dropdown-item" onClick={startReparent}><span>Re-Link Node Parent</span><span>Link</span></button>
              </div>
            )}
          </div>

          {/* Layout Menu */}
          <div className="dropdown">
            <button
              className="btn"
              onClick={() => setOpenDropdown(openDropdown === 'layout' ? null : 'layout')}
            >
              Layout ▾
            </button>
            {openDropdown === 'layout' && (
              <div className="dropdown-menu">
                <button className="dropdown-item" onClick={() => selectLayoutMode('manual')}><span>Manual Freeform</span><span>Free</span></button>
                <button className="dropdown-item" onClick={() => selectLayoutMode('radial')}><span>Auto: Radial</span><span>Balanced</span></button>
                <button className="dropdown-item" onClick={() => selectLayoutMode('right-tree')}><span>Auto: Right Tree</span><span>Tree</span></button>
                <button className="dropdown-item" onClick={() => selectLayoutMode('top-down')}><span>Auto: Top-Down</span><span>Org</span></button>
                <div className="dropdown-divider" />
                <button className="dropdown-item" onClick={runTidyNow}><span>Tidy &amp; Fit to Screen</span><span>Fit</span></button>
              </div>
            )}
          </div>

          <div className="divider-v" />

          <button className="btn" onClick={undo} title="Undo [Ctrl+Z]">↶</button>
          <button className="btn" onClick={redo} title="Redo [Ctrl+Y]">↷</button>

          {/* Style Popover (7 Palettes) */}
          <div className="dropdown">
            <button
              className="btn"
              onClick={() => setOpenDropdown(openDropdown === 'style' ? null : 'style')}
            >
              Style ▾
            </button>
            {openDropdown === 'style' && (
              <div className="dropdown-menu dropdown-menu-right style-popover">
                <div className="popover-section">
                  <span className="popover-label">Canvas Theme (7 Palettes)</span>
                  <select
                    className="palette-select"
                    value={s.palette}
                    onChange={(e) => changePalette(e.target.value as PaletteKey)}
                  >
                    {PALETTE_KEYS.map((k) => (
                      <option key={k} value={k}>
                        {PALETTES[k].label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="popover-section">
                  <span className="popover-label">Accent &amp; Fill</span>
                  <div className="swatch-group">
                    <div style={{ display: 'flex', gap: 8 }}>
                      {pal.swatches.map((hex) => (
                        <span
                          key={hex}
                          className="swatch"
                          style={{ background: hex }}
                          onClick={() => updateSelectedStyle((item) => { item.accent = hex; })}
                        />
                      ))}
                    </div>
                    <button
                      className="fmt-btn"
                      onClick={() => {
                        if (selectedNode) {
                          updateSelectedStyle((item) => {
                            const n = item as MindmapNode;
                            n.fillMode = n.fillMode === 'solid' ? 'outline' : 'solid';
                          });
                        }
                      }}
                    >
                      ◐ Fill
                    </button>
                  </div>
                </div>

                <div className="popover-section">
                  <span className="popover-label">Typography</span>
                  <div className="format-group">
                    <button className="fmt-btn" onClick={() => updateSelectedStyle((i) => { i.fontSize = Math.max(11, (i.fontSize || 16) - 2); })}>A−</button>
                    <button className="fmt-btn" onClick={() => updateSelectedStyle((i) => { i.fontSize = Math.min(36, (i.fontSize || 16) + 2); })}>A+</button>
                    <button className={`fmt-btn ${selectedStylable?.bold ? 'active' : ''}`} onClick={() => updateSelectedStyle((i) => { i.bold = !i.bold; })}><b>B</b></button>
                    <button className={`fmt-btn ${selectedStylable?.italic ? 'active' : ''}`} onClick={() => updateSelectedStyle((i) => { i.italic = !i.italic; })}><i>I</i></button>
                    <button className={`fmt-btn ${selectedStylable?.underline ? 'active' : ''}`} onClick={() => updateSelectedStyle((i) => { i.underline = !i.underline; })}><u>U</u></button>
                    <button className={`fmt-btn ${selectedStylable?.wrap !== false ? 'active' : ''}`} onClick={() => updateSelectedStyle((i) => { i.wrap = !i.wrap; })}>↵Wrap</button>
                  </div>
                </div>

                <div className="popover-section">
                  <span className="popover-label">Alignment</span>
                  <div className="format-group">
                    {(['left', 'center', 'right', 'justify'] as TextAlign[]).map((a) => (
                      <button
                        key={a}
                        className={`fmt-btn ${selectedStylable?.textAlign === a ? 'active' : ''}`}
                        onClick={() => updateSelectedStyle((i) => { i.textAlign = a; })}
                      >
                        {a === 'left' ? '⇤' : a === 'center' ? '⇔' : a === 'right' ? '⇥' : '≡'}
                      </button>
                    ))}
                    {(['top', 'middle', 'bottom'] as VerticalAlign[]).map((v) => (
                      <button
                        key={v}
                        className={`fmt-btn ${selectedStylable?.verticalAlign === v ? 'active' : ''}`}
                        onClick={() => updateSelectedStyle((i) => { i.verticalAlign = v; })}
                      >
                        {v === 'top' ? '⤒' : v === 'middle' ? '↕' : '⤓'}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Export Menu */}
          <div className="dropdown">
            <button
              className="btn btn-primary"
              onClick={() => setOpenDropdown(openDropdown === 'export' ? null : 'export')}
            >
              Export ▾
            </button>
            {openDropdown === 'export' && (
              <div className="dropdown-menu dropdown-menu-right">
                <button className="dropdown-item" onClick={async () => { setOpenDropdown(null); const ctx = canvasRef.current?.getContext('2d'); if (ctx) { await exportSinglePagePDF(ctx, s); setSyncStatus('PDF EXPORTED'); } }}>
                  <span>PDF (Single-Page Map)</span><span>.pdf</span>
                </button>
                <button className="dropdown-item" onClick={() => { setOpenDropdown(null); const ctx = canvasRef.current?.getContext('2d'); if (ctx) { exportPrintWithSeparateAppendix(ctx, s); setSyncStatus('PRINT APPENDIX READY'); } }}>
                  <span>Print / PDF (Separate Notes &amp; Sketches Page)</span><span>Appendix</span>
                </button>
                <button className="dropdown-item" onClick={async () => { setOpenDropdown(null); const ctx = canvasRef.current?.getContext('2d'); if (ctx) { await exportHighResPNG(ctx, s); setSyncStatus('PNG EXPORTED'); } }}>
                  <span>High-Res Image</span><span>.png</span>
                </button>
                <div className="dropdown-divider" />
                <button className="dropdown-item" onClick={saveLocalMM}><span>Standard Mindmap (Native)</span><span>.mm</span></button>
                <button className="dropdown-item" onClick={() => { setOpenDropdown(null); exportOPML(s); setSyncStatus('.OPML EXPORTED'); }}><span>OPML 2.0 Outline</span><span>.opml</span></button>
                <button className="dropdown-item" onClick={() => { setOpenDropdown(null); exportMarkdown(s); setSyncStatus('.MD EXPORTED'); }}><span>Markdown Hierarchy</span><span>.md</span></button>
              </div>
            )}
          </div>

          {/* Sign Out / Lock Account Button */}
          <button
            className="btn"
            title={session ? `Signed in as ${session.email} — Click to Sign Out` : 'Offline Mode — Click to Sign In'}
            onClick={() => {
              if (session) yantraAuth.signOut();
              setOfflineMode(false);
              setAuthReady(false);
            }}
          >
            {session ? 'Sign Out' : 'Auth'}
          </button>
        </div>
      </header>

      {/* Reparenting Banner */}
      {s.reparentSourceId && (
        <div className="reparent-banner">
          <span>🔗 Click the target node to attach this branch under it</span>
          <button
            className="ctx-btn"
            onClick={() => {
              s.reparentSourceId = null;
              bumpUi();
              scheduleRender();
            }}
          >
            Cancel
          </button>
        </div>
      )}

      {/* Compact Single-Row Node Action Bar (Long-Press or Right-Click Only) */}
      {ctxBarStyle && selected && (
        <div className="node-context-bar" style={ctxBarStyle} onClick={(e) => e.stopPropagation()}>
          <button
            className="ctx-btn"
            onClick={() => {
              if (s.selectedType === 'sketch') openEditSketch(selected as YantraSketchCard);
              else openInlineEditor(selected as MindmapNode | YantraStickyNote, s.selectedType);
            }}
          >
            ✎ Edit
          </button>
          {s.selectedType === 'node' && (
            <>
              <button className="ctx-btn" onClick={addChildNode}>+ Child</button>
              <button className="ctx-btn" onClick={addSiblingNode}>+ Sibling</button>
              {selectedNode?.parentId && (
                <button className="ctx-btn" onClick={startReparent}>🔗 Link</button>
              )}
              <button className="ctx-btn" onClick={() => { s.contextBarHidden = true; setDetailPopoverNodeId(selected.id); bumpUi(); }}>📝 Details</button>
              <button className="ctx-btn" onClick={toggleFoldSelected}>Fold</button>
            </>
          )}
          {(s.selectedType === 'sticky' || s.selectedType === 'sketch') && (
            <button
              className="ctx-btn"
              onClick={() => {
                updateHiddenArtifacts((prev) => (prev.includes(selected.id) ? prev : [...prev, selected.id]));
                s.contextBarHidden = true;
                persistState('ARTIFACT HIDDEN');
                scheduleRender();
              }}
            >
              👁 Hide
            </button>
          )}
          <button className="ctx-btn ctx-btn-danger" onClick={deleteSelected}>🗑</button>
          <button className="ctx-btn" onClick={() => { s.contextBarHidden = true; bumpUi(); scheduleRender(); }}>✕</button>
        </div>
      )}

      {/* Inline Text Editor */}
      {editingItem && (
        <div
          className="node-editor-wrapper"
          style={{ left: editingItem.left, top: editingItem.top }}
          onClick={(e) => e.stopPropagation()}
        >
          <textarea
            ref={editorTextareaRef}
            className="node-editor-textarea"
            rows={3}
            value={editingItem.draft}
            onChange={(e) => setEditingItem({ ...editingItem, draft: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                commitInlineEditor(true);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                commitInlineEditor(false);
              }
            }}
          />
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
            <span className="file-meta">Enter = Save • Shift+Enter = New Line</span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button className="btn" onClick={() => commitInlineEditor(false)}>Cancel</button>
              <button className="btn btn-primary" onClick={() => commitInlineEditor(true)}>Save</button>
            </div>
          </div>
        </div>
      )}

      {/* On-Demand Wrappable Descriptive Text Box (Hidden by Default) */}
      {detailPopoverNodeId && (() => {
        const targetNode = s.nodes.find((n) => n.id === detailPopoverNodeId);
        if (!targetNode) return null;
        return (
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              position: 'fixed',
              right: 20,
              top: 76,
              width: 340,
              maxWidth: 'calc(100vw - 32px)',
              background: 'var(--surface-bg, #FAF8F4)',
              border: '1px solid var(--stone-border, #D5CBB8)',
              borderTop: `3px solid ${targetNode.accent || '#C84B31'}`,
              borderRadius: 10,
              boxShadow: '0 14px 36px rgba(0,0,0,0.18)',
              padding: 14,
              zIndex: 4200,
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <strong style={{ fontSize: 14, wordBreak: 'break-word' }}>
                {targetNode.text.replace(/\n/g, ' ')}
              </strong>
              <button className="ctx-btn" onClick={() => setDetailPopoverNodeId(null)}>✕</button>
            </div>
            <textarea
              rows={6}
              value={targetNode.notes || ''}
              placeholder="Descriptive summary or context for this node (saved natively in .mm)..."
              onChange={(e) => {
                targetNode.notes = e.target.value;
                persistState('DETAILS SAVED');
                scheduleRender();
              }}
              style={{
                width: '100%',
                boxSizing: 'border-box',
                resize: 'vertical',
                whiteSpace: 'pre-wrap',
                wordWrap: 'break-word',
                padding: 8,
                borderRadius: 6,
                border: '1px solid var(--stone-border, #D5CBB8)',
                background: '#FFFFFF',
                color: '#1C1E21',
                fontSize: 13,
                lineHeight: 1.5,
              }}
            />
          </div>
        );
      })()}

      {/* Node Notes Drawer */}
      {notePanelOpen && selectedNode && (
        <aside className="note-panel" onClick={(e) => e.stopPropagation()}>
          <div className="note-header">
            <strong style={{ fontSize: 15 }}>Node Notes</strong>
            <button className="ctx-btn" onClick={() => setNotePanelOpen(false)}>✕</button>
          </div>
          <div className="note-body">
            <div className="file-meta" style={{ fontWeight: 700, fontSize: '0.72rem' }}>
              Node: {selectedNode.text.replace(/\n/g, ' ')}
            </div>
            <textarea
              className="note-textarea"
              value={selectedNode.notes || ''}
              placeholder="Capture detailed notes, links, or reflections (saved in .mm)..."
              onChange={(e) => {
                selectedNode.notes = e.target.value;
                persistState('NOTE SAVED');
                scheduleRender();
              }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button className="btn btn-ink" onClick={() => setNotePanelOpen(false)}>Done</button>
            </div>
          </div>
        </aside>
      )}

      {/* Shared Yantra Sketch Modal (from @project-yantra/yantra-sdk) */}
      <YantraSketchModal
        open={sketchModal.open}
        initialStrokes={sketchModal.initialStrokes}
        initialCaption={sketchModal.initialCaption}
        onSave={handleSaveSketch}
        onCancel={() => setSketchModal((prev) => ({ ...prev, open: false }))}
      />

      {/* Close / Switch Map Modal */}
      {closeModalOpen && (
        <div className="modal-backdrop" onClick={() => setCloseModalOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <span className="modal-title">Close or Switch Mindmap</span>
              <button className="btn" onClick={() => setCloseModalOpen(false)}>✕</button>
            </div>
            <div className="folder-bar">
              <div>
                <span className="file-meta">Active Map</span>
                <strong>{s.mapTitle} ({s.nodes.length} nodes)</strong>
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <button className="btn btn-teal" onClick={saveLocalMM}>💾 Save .mm First</button>
                <button className="btn btn-primary" onClick={startBlankMap}>Close &amp; Start Blank</button>
              </div>
            </div>
            <div className="browser-col">
              <div className="browser-col-header">Recent Maps on This Device</div>
              <div className="file-list">
                {recentMaps.length === 0 ? (
                  <div className="file-row"><span className="file-meta">No archived maps yet.</span></div>
                ) : (
                  recentMaps.map((r, idx) => (
                    <div key={`${r.id}_${idx}`} className="file-row">
                      <div>
                        <strong>{r.title}</strong>
                        <span className="file-meta">{r.nodeCount} nodes • {r.updatedAt}</span>
                      </div>
                      <button
                        className="btn btn-ink"
                        onClick={() => {
                          loadMindmapText(r.mm, `${r.title}.mm`);
                          setCloseModalOpen(false);
                        }}
                      >
                        Open
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Document-to-Mindmap Modal (Online-Only AI via Yantra Vault + Kosh) */}
      {docModalOpen && (
        <div className="modal-backdrop" onClick={() => !docBusy && setDocModalOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <span className="modal-title">AI Document Import (Vault + Kosh)</span>
              <button className="btn" disabled={Boolean(docBusy)} onClick={() => setDocModalOpen(false)}>✕</button>
            </div>

            {!isOnline && (
              <div className="folder-bar" style={{ borderColor: 'var(--brand-coral)', color: 'var(--brand-coral)' }}>
                <strong style={{ fontSize: 13 }}>
                  Internet connection required for the AI model to analyze documents.
                </strong>
              </div>
            )}

            {/* Yantra Vault Key Connection Strip */}
            <div className="folder-bar" style={{ flexWrap: 'wrap', gap: 8 }}>
              <div>
                <span className="file-meta">AI Credentials (Yantra Vault)</span>
                <strong style={{ fontSize: 12 }}>
                  {vaultConfig
                    ? `🔓 Connected: ${vaultConfig.provider.toUpperCase()} Key`
                    : '🔒 Vault Locked — Connect API Key to Run AI'}
                </strong>
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <button className="btn" onClick={() => setVaultSetupOpen((v) => !v)}>
                  {vaultConfig ? 'Change Key' : 'Unlock Vault / Key'}
                </button>
                {vaultConfig && (
                  <button
                    className="btn"
                    onClick={() => {
                      clearLocalEncryptedVault();
                      setVaultConfig(null);
                    }}
                  >
                    Lock
                  </button>
                )}
              </div>
            </div>

            {vaultSetupOpen && (
              <div
                style={{
                  border: '1px solid var(--stone-border, #D5CBB8)',
                  borderRadius: 8,
                  padding: 10,
                  background: 'var(--canvas-bg, #F3EFE6)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                  <input
                    type="password"
                    className="text-input"
                    style={{ flex: 1, minWidth: 160 }}
                    value={vaultPassphrase}
                    onChange={(e) => setVaultPassphrase(e.target.value)}
                    placeholder="Cloud .yantra-vault passphrase (optional)"
                  />
                  <button
                    className="btn btn-ink"
                    disabled={vaultBusy || !isOnline}
                    onClick={() => void handleUnlockCloudVault()}
                  >
                    ☁ Load Cloud Vault
                  </button>
                </div>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                  <select
                    className="palette-select"
                    style={{ width: 130 }}
                    value={vaultProviderInput}
                    onChange={(e) => setVaultProviderInput(e.target.value as AIProviderId)}
                  >
                    <option value="openrouter">OpenRouter</option>
                    <option value="gemini">Google Gemini</option>
                    <option value="anthropic">Anthropic Claude</option>
                    <option value="openai">OpenAI</option>
                  </select>
                  <input
                    type="password"
                    className="text-input"
                    style={{ flex: 1, minWidth: 160 }}
                    value={vaultKeyInput}
                    onChange={(e) => {
                      const val = e.target.value;
                      setVaultKeyInput(val);
                      if (val.trim().length > 6) setVaultProviderInput(inferProviderFromKey(val));
                    }}
                    placeholder="Or paste API key (encrypted locally)…"
                  />
                  <button
                    className="btn btn-primary"
                    disabled={vaultBusy}
                    onClick={() => void handleSaveVaultKey()}
                  >
                    Save Encrypted
                  </button>
                </div>
              </div>
            )}

            <div className="folder-bar">
              <div>
                <span className="file-meta">Upload .md, .txt, .docx, or .pdf</span>
                <span className="file-meta" style={{ color: 'var(--graphite-ink)' }}>{docFileStatus}</span>
              </div>
              <button className="btn btn-ink" disabled={Boolean(docBusy)} onClick={() => docFileInputRef.current?.click()}>Choose File…</button>
              <input
                ref={docFileInputRef}
                type="file"
                accept=".md,.txt,.docx,.pdf,.html,.htm"
                style={{ display: 'none' }}
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  setDocFileStatus(`Reading ${file.name}...`);
                  setDocAiError(null);
                  try {
                    const res = await readDocumentFileToMarkdown(file);
                    setDocSourceText(res.text);
                    setDocFileStatus(res.summary);
                    setDocStep('input');
                  } catch (err) {
                    setDocFileStatus(err instanceof Error ? err.message : 'Error reading file');
                  }
                  e.target.value = '';
                }}
              />
            </div>

            <div className="folder-bar" style={{ flexWrap: 'wrap', gap: 8 }}>
              <div style={{ display: 'flex', gap: 10, fontSize: 12 }}>
                <label><input type="radio" checked={docTargetMode === 'tabs'} onChange={() => setDocTargetMode('tabs')} /> Separate Workbook Tabs</label>
                <label><input type="radio" checked={docTargetMode === 'replace'} onChange={() => setDocTargetMode('replace')} /> Replace Map</label>
                <label><input type="radio" checked={docTargetMode === 'attach'} onChange={() => setDocTargetMode('attach')} /> Attach to Node</label>
              </div>
              <label style={{ fontSize: 12 }}>
                <input type="checkbox" checked={docAutoFold} onChange={(e) => setDocAutoFold(e.target.checked)} /> Auto-fold deep branches
              </label>
            </div>

            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                type="text"
                className="text-input"
                style={{ flex: 1, minWidth: 220 }}
                value={docTopicQuery}
                onChange={(e) => setDocTopicQuery(e.target.value)}
                placeholder="Describe content/sections to find (e.g. Commercials, T&C, Datacenter & Technical)"
              />
              <select
                className="palette-select"
                style={{ maxWidth: 230 }}
                value={selectedKoshModel}
                onChange={(e) => setSelectedKoshModel(e.target.value)}
              >
                {koshModels.map((m) => (
                  <option key={m.id} value={m.id}>{m.label}</option>
                ))}
              </select>
            </div>

            {docAiError && (
              <div style={{ padding: '8px 10px', borderRadius: 6, background: 'rgba(200,75,49,0.1)', border: '1px solid var(--brand-coral)', color: '#8E2D1E', fontSize: 12.5 }}>
                {docAiError}
              </div>
            )}

            {docBusy && (
              <div style={{ padding: '8px 10px', borderRadius: 6, background: 'var(--canvas-bg, #F3EFE6)', border: '1px solid var(--stone-border, #D5CBB8)', fontSize: 12.5, fontWeight: 600 }}>
                ⏳ {docBusy}
              </div>
            )}

            {docStep === 'input' ? (
              <>
                <textarea
                  className="text-input"
                  rows={6}
                  value={docSourceText}
                  onChange={(e) => setDocSourceText(e.target.value)}
                  placeholder="Paste document text or choose a .pdf / .docx / .md file above..."
                />
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                  <button className="btn" disabled={Boolean(docBusy)} onClick={() => setDocModalOpen(false)}>Cancel</button>
                  <button
                    className="btn btn-primary"
                    disabled={!isOnline || Boolean(docBusy)}
                    onClick={() => void handleScanDocument()}
                  >
                    1. AI Scan Document
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="browser-col">
                  <div className="browser-col-header">
                    AI Discovered Sections ({docMatches.filter((m) => m.confirmed).length} / {docMatches.length} confirmed)
                  </div>
                  <div className="file-list" style={{ maxHeight: 220 }}>
                    {docMatches.length === 0 ? (
                      <div className="file-row"><span className="file-meta">No matching sections found.</span></div>
                    ) : (
                      docMatches.map((m) => (
                        <label key={m.id} className="file-row" style={{ cursor: 'pointer', alignItems: 'flex-start', gap: 8 }}>
                          <input
                            type="checkbox"
                            checked={m.confirmed}
                            onChange={() =>
                              setDocMatches((prev) =>
                                prev.map((x) => (x.id === m.id ? { ...x, confirmed: !x.confirmed } : x))
                              )
                            }
                          />
                          <div style={{ flex: 1 }}>
                            <strong>[{m.queryTopic}] {m.heading}</strong>{' '}
                            <span className="file-meta">({m.pages})</span>
                            <span className="file-meta" style={{ display: 'block' }}>{m.snippet}</span>
                          </div>
                        </label>
                      ))
                    )}
                  </div>
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                  <button className="btn" disabled={Boolean(docBusy)} onClick={() => setDocStep('input')}>← Back</button>
                  <button
                    className="btn btn-primary"
                    disabled={!isOnline || Boolean(docBusy) || docMatches.filter((m) => m.confirmed).length === 0}
                    onClick={() => void handleRunDocImport()}
                  >
                    2. Build AI Mindmap(s)
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* Unified Cloud Vault Modal (Google Drive + OneDrive via YantraAuth) */}
      {cloudModalOpen && (
        <div className="modal-backdrop" onClick={() => setCloudModalOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <span className="modal-title">
                {cloudProvider === 'onedrive' ? 'OneDrive' : 'Google Drive'} — Mandala Vault (.mm)
              </span>
              <button className="btn" onClick={() => setCloudModalOpen(false)}>✕</button>
            </div>

            {cloudError && (
              <div className="folder-bar" style={{ borderColor: 'var(--brand-coral)', color: 'var(--brand-coral)' }}>
                <span style={{ fontSize: 13 }}>{cloudError}</span>
                <button
                  className="btn btn-primary"
                  onClick={() => {
                    setCloudModalOpen(false);
                    yantraAuth.signOut();
                    setAuthReady(false);
                  }}
                >
                  Re-Authenticate
                </button>
              </div>
            )}

            <div className="folder-bar">
              <div>
                <span className="file-meta">Folder Path</span>
                <strong style={{ fontSize: 13 }}>📁 {cloudFolderStack.map((f) => f.name).join(' / ')}</strong>
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                {cloudFolderStack.length > 1 && (
                  <button
                    className="btn"
                    onClick={() => {
                      const nextStack = cloudFolderStack.slice(0, -1);
                      setCloudFolderStack(nextStack);
                      void refreshCloudFolder(cloudProvider, nextStack[nextStack.length - 1].id);
                    }}
                  >
                    ↑ Up
                  </button>
                )}
                <button className="btn" onClick={() => void handleCreateCloudFolder()}>+ New Folder</button>
              </div>
            </div>

            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input
                type="text"
                className="text-input"
                value={cloudFilename}
                onChange={(e) => setCloudFilename(e.target.value)}
                placeholder="mindmap-name"
              />
              <button className="btn btn-ink" disabled={cloudLoading} onClick={() => void handleSaveToCloud(true)}>
                💾 Save New
              </button>
              {s.cloudFileId && s.cloudProvider === cloudProvider && (
                <button className="btn btn-primary" disabled={cloudLoading} onClick={() => void handleSaveToCloud(false)}>
                  ↻ Overwrite
                </button>
              )}
            </div>

            <div className="browser-grid">
              <div className="browser-col">
                <div className="browser-col-header">Subfolders</div>
                <div className="file-list">
                  {cloudLoading ? (
                    <div className="file-row"><span className="file-meta">Loading…</span></div>
                  ) : cloudFolders.length === 0 ? (
                    <div className="file-row"><span className="file-meta">No subfolders</span></div>
                  ) : (
                    cloudFolders.map((f) => (
                      <div
                        key={f.id}
                        className="file-row"
                        style={{ cursor: 'pointer' }}
                        onClick={() => {
                          setCloudFolderStack((prev) => [...prev, f]);
                          void refreshCloudFolder(cloudProvider, f.id);
                        }}
                      >
                        <span>📁 {f.name}</span>
                        <span className="btn" style={{ padding: '2px 6px' }}>Open ▸</span>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="browser-col">
                <div className="browser-col-header">Mindmaps (.mm / .opml / .json)</div>
                <div className="file-list">
                  {cloudLoading ? (
                    <div className="file-row"><span className="file-meta">Loading…</span></div>
                  ) : cloudFiles.length === 0 ? (
                    <div className="file-row"><span className="file-meta">No mindmaps here yet</span></div>
                  ) : (
                    cloudFiles.map((f) => (
                      <div key={f.id} className="file-row">
                        <div>
                          <strong>{f.name}</strong>
                          <span className="file-meta">{new Date(f.modifiedTime).toLocaleDateString()}</span>
                        </div>
                        <button className="btn" onClick={() => void handleLoadFromCloud(f)}>Load</button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Hidden Local File Input */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".mm,.opml,.json"
        style={{ display: 'none' }}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          const reader = new FileReader();
          reader.onload = (ev) => {
            try {
              loadMindmapText(String(ev.target?.result || ''), file.name);
            } catch (err) {
              alert(err instanceof Error ? err.message : 'Could not open file');
            }
          };
          reader.readAsText(file);
          e.target.value = '';
        }}
      />

      {/* Main Infinite Canvas */}
      <div id="canvas-container" ref={containerRef}>
        <canvas
          id="mindmap-canvas"
          ref={canvasRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onWheel={handleWheel}
          onContextMenu={handleContextMenu}
          onDoubleClick={handleDoubleClick}
        />
      </div>

      {/* Workbook Bottom Tab Strip */}
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          position: 'fixed',
          left: 14,
          bottom: 48,
          zIndex: 2500,
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          maxWidth: 'calc(100vw - 28px)',
          overflowX: 'auto',
          padding: '4px 6px',
          background: 'var(--surface-bg, #FAF8F4)',
          border: '1px solid var(--stone-border, #D5CBB8)',
          borderRadius: 8,
          boxShadow: '0 4px 14px rgba(0,0,0,0.08)',
        }}
      >
        {workbookTabs.map((tab) => (
          <div
            key={tab.id}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}
          >
            <button
              className={`btn ${tab.id === activeTabId ? 'btn-ink' : ''}`}
              style={{ padding: '3px 10px', fontSize: 12, whiteSpace: 'nowrap', borderTopRightRadius: 0, borderBottomRightRadius: 0 }}
              onClick={() => switchWorkbookTab(tab)}
            >
              {tab.title}
            </button>
            <button
              className={`btn ${tab.id === activeTabId ? 'btn-ink' : ''}`}
              style={{ padding: '3px 6px', fontSize: 11, borderTopLeftRadius: 0, borderBottomLeftRadius: 0, opacity: 0.8 }}
              title={`Close tab "${tab.title}"`}
              onClick={(e) => {
                e.stopPropagation();
                closeWorkbookTab(tab.id);
              }}
            >
              ×
            </button>
          </div>
        ))}
        <button
          className="btn"
          style={{ padding: '3px 8px', fontSize: 12 }}
          title="Add New Workbook Tab"
          onClick={addNewWorkbookTab}
        >
          + Tab
        </button>
        {hiddenArtifactIds.length > 0 && (
          <button
            className="btn btn-primary"
            style={{ padding: '3px 8px', fontSize: 12, whiteSpace: 'nowrap' }}
            onClick={() => setHiddenTrayOpen((o) => !o)}
          >
            Hidden ({hiddenArtifactIds.length})
          </button>
        )}
      </div>

      {/* Hidden Artifacts Restore Tray */}
      {hiddenTrayOpen && hiddenArtifactIds.length > 0 && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            position: 'fixed',
            left: 14,
            bottom: 90,
            zIndex: 2600,
            width: 280,
            background: 'var(--surface-bg, #FAF8F4)',
            border: '1px solid var(--stone-border, #D5CBB8)',
            borderRadius: 8,
            padding: 10,
            boxShadow: '0 10px 28px rgba(0,0,0,0.16)',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong style={{ fontSize: 12 }}>Hidden Stickies &amp; Sketches</strong>
            <button
              className="btn"
              style={{ padding: '2px 6px', fontSize: 11 }}
              onClick={() => {
                updateHiddenArtifacts([]);
                setHiddenTrayOpen(false);
                persistState('ARTIFACTS RESTORED');
                scheduleRender();
              }}
            >
              Show All
            </button>
          </div>
          {hiddenArtifactIds.map((hid) => {
            const st = s.stickies.find((x) => x.id === hid);
            const sk = s.sketches.find((x) => x.id === hid);
            const label = st ? `Sticky: ${st.text.slice(0, 26)}` : sk ? `Sketch: ${sk.caption || 'Untitled'}` : hid;
            return (
              <div key={hid} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12 }}>
                <span>{label}</span>
                <button
                  className="btn"
                  style={{ padding: '2px 6px', fontSize: 11 }}
                  onClick={() => {
                    updateHiddenArtifacts((prev) => prev.filter((x) => x !== hid));
                    persistState('ARTIFACT RESTORED');
                    scheduleRender();
                  }}
                >
                  Restore
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* Bottom Status & Zoom Bar */}
      <footer className="bottom-bar">
        <div className="control-pill">
          <span>
            NODES: {s.nodes.length} | STICKIES: {s.stickies.length} | SKETCHES: {s.sketches.length} | {s.layoutMode.toUpperCase()}
          </span>
          <span>•</span>
          <span>{syncStatus}</span>
          <span>•</span>
          <span>
            {!isOnline
              ? 'OFFLINE (LOCAL CACHE)'
              : session
                ? `${session.provider.toUpperCase()}: ${session.email}${cloudDirty ? ' • UNSYNCED' : ' • SYNCED'}`
                : 'LOCAL ONLY'}
          </span>
          <span>•</span>
          <a href="./privacy.html" target="_blank" rel="noreferrer" style={{ color: 'inherit', textDecoration: 'underline' }}>
            Privacy
          </a>
        </div>
        <div className="control-pill">
          <button className="btn" style={{ padding: '3px 8px' }} onClick={() => { s.scale = Math.min(3, s.scale * 1.15); scheduleRender(); bumpUi(); }}>+</button>
          <span>{Math.round(s.scale * 100)}%</span>
          <button className="btn" style={{ padding: '3px 8px' }} onClick={() => { s.scale = Math.max(0.25, s.scale * 0.85); scheduleRender(); bumpUi(); }}>−</button>
          <button className="btn" style={{ padding: '3px 8px' }} onClick={fitMapToViewport}>Fit Map</button>
        </div>
      </footer>
    </>
  );
}
