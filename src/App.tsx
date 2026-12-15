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
import {
  ensureRemoteOAuthConfig,
  getMandalaProviderWallets,
  getMandalaVaultSummary,
  getMandalaWalletLedger,
  getMandalaWalletSummary,
  loadMandalaProcessingGoal,
  MandalaSealIcon,
  refreshMandalaOpenRouterWallet,
  resolveMandalaStageModel,
  saveMandalaProcessingGoal,
  yantraAuth,
  yantraVault,
  type ProviderWalletState,
  type RoutingGoal,
} from './yantraClient';
import { exportPrintWithSeparateAppendix } from './printAppendix';
import { KeyVaultModal } from './KeyVaultModal';
import {
  aiBuildSmartTree,
  aiPartitionMatchesIntoThemes,
  aiScanDocumentForTopics,
  consolidateMatches,
  type ScannedSectionMatch,
  type TreeBranchWidth,
  type TreeMaxDepth,
} from './guidedImport';
import {
  deleteLibraryDocument,
  exportLibraryDocumentToFile,
  listCloudLibraryDocuments,
  listLibraryDocuments,
  parseLibraryDocumentFile,
  pullLibraryDocumentFromCloud,
  saveLibraryDocument,
  syncLibraryDocumentToCloud,
  type CloudLibraryIndexEntry,
  type MandalaLibraryDocument,
  type MandalaTopicPass,
} from './docLibrary';

const CURATED_NODE_COLORS: Array<{ name: string; hex: string }> = [
  { name: 'Terracotta', hex: '#C84B31' },
  { name: 'Forest', hex: '#2E6F5E' },
  { name: 'Slate Blue', hex: '#2C5E8A' },
  { name: 'Ochre', hex: '#B87D14' },
  { name: 'Plum', hex: '#7A3E65' },
  { name: 'Teal', hex: '#1E7C8A' },
  { name: 'Olive', hex: '#5B7A3B' },
  { name: 'Charcoal', hex: '#333840' },
];

function utf8ToBase64(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function base64ToUtf8(b64: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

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

/**
 * Serializes the active map as standard FreeMind .mm XML while embedding all
 * workbook tabs inside <sm_workbook ... /> when multiple tabs exist so saving
 * (Local or Cloud) preserves the entire multi-tab workbook in one .mm file.
 */
function serializeWorkbookToMM(
  activeState: MindmapState,
  activeHiddenIds: string[],
  tabs: WorkbookTab[]
): string {
  const activeSingleMM = serializeMMWithHidden(activeState, activeHiddenIds);
  const syncedTabs: WorkbookTab[] = tabs.some((t) => t.id === activeState.mapId)
    ? tabs.map((t) =>
        t.id === activeState.mapId
          ? { ...t, title: activeState.mapTitle || t.title, mm: activeSingleMM }
          : t
      )
    : [
        ...tabs,
        {
          id: activeState.mapId,
          title: activeState.mapTitle || 'Main Map',
          mm: activeSingleMM,
        },
      ];

  if (syncedTabs.length <= 1) return activeSingleMM;

  const payload = utf8ToBase64(
    JSON.stringify({
      activeId: activeState.mapId,
      tabs: syncedTabs.map((t) => ({ id: t.id, title: t.title, mm: t.mm })),
    })
  );
  const wbMarker = `  <sm_workbook activeId="${activeState.mapId}" payload="${payload}" />
</map>`;
  if (activeSingleMM.includes('</map>')) {
    return activeSingleMM.replace(/<\/map>\s*$/, wbMarker);
  }
  return activeSingleMM;
}

function extractWorkbookFromMM(
  xml: string
): { activeId: string; tabs: WorkbookTab[] } | null {
  try {
    const match = xml.match(/<sm_workbook\s+activeId="([^"]*)"\s+payload="([^"]*)"\s*\/?>/i);
    if (!match || !match[2]) return null;
    const decoded = JSON.parse(base64ToUtf8(match[2])) as {
      activeId?: string;
      tabs?: Array<{ id?: string; title?: string; mm?: string }>;
    };
    if (!decoded || !Array.isArray(decoded.tabs) || decoded.tabs.length === 0) return null;
    const cleanTabs: WorkbookTab[] = decoded.tabs
      .filter((t) => t && typeof t.mm === 'string' && t.mm.trim().length > 0)
      .map((t, idx) => ({
        id: t.id || `tab_${idx}_${Date.now()}`,
        title: (t.title || `Tab ${idx + 1}`).trim(),
        mm: t.mm!,
      }));
    if (!cleanTabs.length) return null;
    return {
      activeId: decoded.activeId || cleanTabs[0].id,
      tabs: cleanTabs,
    };
  } catch {
    return null;
  }
}

const STORAGE_KEY_WORKBOOK = 'sutramandal_workbook_tabs_v1';

const STORAGE_KEY_MM = 'sutramandal_native_mm_v4';
const STORAGE_KEY_META = 'sutramandal_meta_v4';
const STORAGE_KEY_RECENTS = 'sutramandal_recent_maps_v1';
const LEGACY_KEYS = ['sutramandal_native_mm_v3', 'sutramandal_native_mm_v2'];

type DropdownId = 'file' | 'insert' | 'layout' | 'fold' | 'style' | 'export' | null;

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
  const scanCacheFileInputRef = useRef<HTMLInputElement | null>(null);

  const stateRef = useRef<MindmapState>(createInitialState());
  const historyByTabRef = useRef<Record<string, string[]>>({});
  const redoByTabRef = useRef<Record<string, string[]>>({});
  const [undoToast, setUndoToast] = useState<{ id: number; label: string } | null>(null);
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
    const next =
      typeof updater === 'function' ? updater(hiddenArtifactIdsRef.current) : updater;
    hiddenArtifactIdsRef.current = next;
    setHiddenArtifactIds(next);
  }, []);

  // On-demand wrappable descriptive text box (draggable, auto-dismissed on modals/Escape/canvas click)
  const [detailPopoverNodeId, setDetailPopoverNodeId] = useState<string | null>(null);
  const [detailPopoverPos, setDetailPopoverPos] = useState<{ x: number; y: number }>(() => ({
    x: typeof window !== 'undefined' ? Math.max(20, window.innerWidth - 380) : 420,
    y: 78,
  }));
  const detailDragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

  // Branch Color Cascade toggle (ON by default so coloring a node colors its entire branch)
  const [cascadeColorToChildren, setCascadeColorToChildren] = useState<boolean>(true);
  // Dedicated touch-friendly Color & Fill popover opened from the node context bar
  const [colorPopoverOpen, setColorPopoverOpen] = useState<boolean>(false);
  // Tab close confirmation safeguard state
  const [pendingCloseTab, setPendingCloseTab] = useState<WorkbookTab | null>(null);

  // Multi-map Workbook Tabs (bottom tab bar) — backed by workbookTabsRef for synchronous, race-free switching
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
  const workbookTabsRef = useRef<WorkbookTab[]>(workbookTabs);
  const commitWorkbookTabs = useCallback((nextTabs: WorkbookTab[]) => {
    workbookTabsRef.current = nextTabs;
    setWorkbookTabs(nextTabs);
    try {
      localStorage.setItem(STORAGE_KEY_WORKBOOK, JSON.stringify(nextTabs));
    } catch {
      // ignore
    }
  }, []);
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
  const [docFileName, setDocFileName] = useState<string>('');
  const [docMaxBuckets, setDocMaxBuckets] = useState<number>(2);
  const [docMaxDepth, setDocMaxDepth] = useState<TreeMaxDepth>(3);
  const [docBranchWidth, setDocBranchWidth] = useState<TreeBranchWidth>('standard');
  const [libraryDocs, setLibraryDocs] = useState<MandalaLibraryDocument[]>([]);
  const [selectedLibraryDocId, setSelectedLibraryDocId] = useState<string>('');
  const [selectedPassId, setSelectedPassId] = useState<string>('');
  const [cloudLibraryList, setCloudLibraryList] = useState<CloudLibraryIndexEntry[]>([]);
  const [cloudLibraryOpen, setCloudLibraryOpen] = useState<boolean>(false);
  const [docBusy, setDocBusy] = useState<string | null>(null);
  const [docAiError, setDocAiError] = useState<string | null>(null);
  const importAbortRef = useRef<AbortController | null>(null);

  // Yantra SDK Key Vault & Kosh Model Registry State (Exact Saar Pattern)
  const [vaultTick, setVaultTick] = useState<number>(0);
  const [keyVaultModalOpen, setKeyVaultModalOpen] = useState<boolean>(false);
  const [walletPopoverOpen, setWalletPopoverOpen] = useState<boolean>(false);
  const [isRefreshingWallet, setIsRefreshingWallet] = useState<boolean>(false);
  const [processingGoal, setProcessingGoal] = useState<RoutingGoal>(() => loadMandalaProcessingGoal());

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
  const dragDropTargetIdRef = useRef<string | null>(null);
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

    // Drag-to-Reparent visual cue: dashed accent halo + connector + "Drop to make child" pill
    const dropTargetId = dragDropTargetIdRef.current;
    const dragged = candidateRef.current;
    if (isDraggingRef.current && dropTargetId && dragged && dragged.type === 'node') {
      const targetNode = s.nodes.find((n) => n.id === dropTargetId);
      if (targetNode) {
        const tb = targetNode._bounds || (() => {
          const { w, h } = computeNodeLayout(ctx, targetNode, s.palette);
          return { x: targetNode.x - w / 2, y: targetNode.y - h / 2, w, h };
        })();
        const tx = targetNode.x * s.scale + s.panX;
        const ty = targetNode.y * s.scale + s.panY;
        const dx = dragged.item.x * s.scale + s.panX;
        const dy = dragged.item.y * s.scale + s.panY;
        const rx = tb.x * s.scale + s.panX - 6;
        const ry = tb.y * s.scale + s.panY - 6;
        const rw = tb.w * s.scale + 12;
        const rh = tb.h * s.scale + 12;

        ctx.save();
        // Preview dashed link line
        ctx.beginPath();
        ctx.setLineDash([6, 4]);
        ctx.strokeStyle = '#C84B31';
        ctx.lineWidth = 2.5;
        ctx.moveTo(tx, ty);
        ctx.lineTo(dx, dy);
        ctx.stroke();

        // Target highlight frame
        ctx.fillStyle = 'rgba(200, 75, 49, 0.12)';
        ctx.strokeStyle = '#C84B31';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.roundRect(rx, ry, rw, rh, 12);
        ctx.fill();
        ctx.stroke();

        // "Drop to make child" pill badge above target
        ctx.setLineDash([]);
        const badgeText = 'Drop to make child';
        ctx.font = '600 11px sans-serif';
        const bw = ctx.measureText(badgeText).width + 16;
        const bh = 22;
        const bx = tx - bw / 2;
        const by = ry - bh - 6;
        ctx.fillStyle = '#C84B31';
        ctx.beginPath();
        ctx.roundRect(bx, by, bw, bh, 6);
        ctx.fill();
        ctx.fillStyle = '#FFFFFF';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(badgeText, tx, by + bh / 2);
        ctx.restore();
      }
    }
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
      selectedId: s.selectedId,
      selectedType: s.selectedType,
      hiddenIds: [...hiddenArtifactIdsRef.current],
      nodes: s.nodes,
      stickies: s.stickies,
      sketches: s.sketches,
    });
  };

  const pushHistory = useCallback((toastLabel?: string) => {
    const tabKey = stateRef.current.mapId;
    const stack = historyByTabRef.current[tabKey] || [];
    stack.push(snapshot());
    if (stack.length > 50) stack.shift();
    historyByTabRef.current[tabKey] = stack;
    redoByTabRef.current[tabKey] = [];
    if (toastLabel) {
      setUndoToast({ id: Date.now(), label: toastLabel });
    }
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
        const prevTabs = workbookTabsRef.current;
        const exists = prevTabs.some((t) => t.id === s.mapId);
        const nextTabs = exists
          ? prevTabs.map((t) =>
              t.id === s.mapId
                ? { ...t, title: s.mapTitle || 'Main Map', mm, cloudFileId: s.cloudFileId, cloudFileName: s.cloudFileName }
                : t
            )
          : [...prevTabs, { id: s.mapId, title: s.mapTitle || 'Main Map', mm, cloudFileId: s.cloudFileId, cloudFileName: s.cloudFileName }];
        commitWorkbookTabs(nextTabs);
        setCloudDirty(true);
      } catch {
        // ignore storage quota issues
      }
      if (statusMsg) setSyncStatus(statusMsg);
      else setSyncStatus('CACHED IN BROWSER');
      bumpUi();
    },
    [bumpUi, commitWorkbookTabs]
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

  // Hydrate shared OAuth config & Kosh model catalog via Yantra SDK VaultManager
  useEffect(() => {
    void ensureRemoteOAuthConfig();
    const onWalletUpdated = () => setVaultTick((t) => t + 1);
    const onAuthUpdated = () => {
      setVaultTick((t) => t + 1);
      const s = yantraAuth.getSession();
      if (s && (s.provider === 'google' || s.provider === 'microsoft')) {
        void yantraVault
          .syncWorkspacesWithCloud()
          .catch(() => {})
          .finally(() => {
            void yantraVault
              .autoDiscoverAndRegisterCloudVault()
              .finally(() => setVaultTick((t) => t + 1));
          });
      }
    };
    window.addEventListener('yantra:wallet-updated', onWalletUpdated);
    window.addEventListener('yantra:auth-updated', onAuthUpdated);
    if (yantraAuth.getSession()) onAuthUpdated();

    void yantraVault.fetchGlobalCatalog(false).then(() => {
      setVaultTick((t) => t + 1);
    }).catch(() => {});
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('yantra:wallet-updated', onWalletUpdated);
      window.removeEventListener('yantra:auth-updated', onAuthUpdated);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  // Hydrate persistent Named Document & Multi-Pass Library from IndexedDB
  useEffect(() => {
    let cancelled = false;
    void listLibraryDocuments()
      .then((docs) => {
        if (cancelled) return;
        setLibraryDocs(docs);
        if (docs.length && !selectedLibraryDocId) {
          setSelectedLibraryDocId(docs[0].id);
          if (docs[0].passes.length) {
            setSelectedPassId(docs[0].passes[0].id);
          }
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [docModalOpen]);

  // Auto-dismiss post-action Undo pill after 7.5s
  useEffect(() => {
    if (!undoToast) return;
    const timer = window.setTimeout(() => {
      setUndoToast((curr) => (curr && curr.id === undoToast.id ? null : curr));
    }, 7500);
    return () => window.clearTimeout(timer);
  }, [undoToast]);

  // Auto-dismiss Details & Color popovers whenever any modal opens so nothing floats over dialogs
  useEffect(() => {
    if (docModalOpen || cloudModalOpen || closeModalOpen || keyVaultModalOpen || sketchModal.open || pendingCloseTab) {
      setDetailPopoverNodeId(null);
      setColorPopoverOpen(false);
    }
  }, [docModalOpen, cloudModalOpen, closeModalOpen, keyVaultModalOpen, sketchModal.open, pendingCloseTab]);

  // Close dropdowns only when pointerdown occurs outside any .dropdown container
  useEffect(() => {
    const handleDocPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && target.closest('.dropdown')) return;
      setOpenDropdown(null);
    };
    document.addEventListener('pointerdown', handleDocPointerDown);
    return () => document.removeEventListener('pointerdown', handleDocPointerDown);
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
        fillMode: parent.parentId ? parent.fillMode : 'outline',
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
      setUndoToast({ id: Date.now(), label: 'Deleted branch' });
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

  const foldMapToDepth = useCallback(
    (maxVisibleDepth: number) => {
      setOpenDropdown(null);
      const s = stateRef.current;
      if (!s.nodes.length) return;
      pushHistory();

      const byId = new Map<string, MindmapNode>();
      const hasChildren = new Set<string>();
      for (const n of s.nodes) {
        byId.set(n.id, n);
        if (n.parentId) hasChildren.add(n.parentId);
      }

      const depthCache = new Map<string, number>();
      const getDepth = (node: MindmapNode): number => {
        if (depthCache.has(node.id)) return depthCache.get(node.id)!;
        if (!node.parentId) {
          depthCache.set(node.id, 0);
          return 0;
        }
        let d = 0;
        let curr: MindmapNode | undefined = node;
        const visited = new Set<string>();
        while (curr && curr.parentId && !visited.has(curr.id)) {
          visited.add(curr.id);
          d += 1;
          curr = byId.get(curr.parentId);
        }
        depthCache.set(node.id, d);
        return d;
      };

      for (const n of s.nodes) {
        if (!hasChildren.has(n.id)) {
          n.collapsed = false;
          continue;
        }
        const depth = getDepth(n);
        n.collapsed = depth >= maxVisibleDepth;
      }

      const ctx = canvasRef.current?.getContext('2d');
      if (ctx && s.layoutMode !== 'manual') {
        applyAutoLayout(ctx, s.nodes, s.palette, s.layoutMode);
      }
      const label =
        maxVisibleDepth >= 99
          ? 'UNFOLDED ALL LEVELS'
          : maxVisibleDepth === 1
            ? 'FOLDED TO LEVEL 1'
            : `FOLDED TO ${maxVisibleDepth} LEVELS`;
      setUndoToast({ id: Date.now(), label: label.toLowerCase() });
      persistState(label);
      fitMapToViewport();
    },
    [fitMapToViewport, persistState, pushHistory]
  );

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
    const s = stateRef.current;
    const tabKey = s.mapId;
    const stack = historyByTabRef.current[tabKey] || [];
    if (!stack.length) return;
    const redoStack = redoByTabRef.current[tabKey] || [];
    redoStack.push(snapshot());
    redoByTabRef.current[tabKey] = redoStack;

    const prev = JSON.parse(stack.pop()!) as Partial<MindmapState> & { hiddenIds?: string[] };
    historyByTabRef.current[tabKey] = stack;

    s.mapTitle = prev.mapTitle || 'Untitled Mindmap';
    s.mapSubtitle = prev.mapSubtitle || '';
    s.layoutMode = prev.layoutMode || 'manual';
    s.nodes = (prev.nodes || []).map((n, i) => normalizeNode(n, i, s.palette));
    s.stickies = (prev.stickies || []).map((st, i) => normalizeSticky(st, i));
    s.sketches = (prev.sketches || []).map((sk, i) => normalizeSketch(sk, i));
    if (prev.selectedId) s.selectedId = prev.selectedId;
    if (prev.selectedType) s.selectedType = prev.selectedType;
    if (Array.isArray(prev.hiddenIds)) updateHiddenArtifacts(prev.hiddenIds);
    s.contextBarHidden = true;
    setUndoToast(null);
    persistState('UNDO');
    scheduleRender();
  }, [persistState, scheduleRender, updateHiddenArtifacts]);

  const redo = useCallback(() => {
    const s = stateRef.current;
    const tabKey = s.mapId;
    const redoStack = redoByTabRef.current[tabKey] || [];
    if (!redoStack.length) return;
    const stack = historyByTabRef.current[tabKey] || [];
    stack.push(snapshot());
    historyByTabRef.current[tabKey] = stack;

    const next = JSON.parse(redoStack.pop()!) as Partial<MindmapState> & { hiddenIds?: string[] };
    redoByTabRef.current[tabKey] = redoStack;

    s.mapTitle = next.mapTitle || 'Untitled Mindmap';
    s.mapSubtitle = next.mapSubtitle || '';
    s.layoutMode = next.layoutMode || 'manual';
    s.nodes = (next.nodes || []).map((n, i) => normalizeNode(n, i, s.palette));
    s.stickies = (next.stickies || []).map((st, i) => normalizeSticky(st, i));
    s.sketches = (next.sketches || []).map((sk, i) => normalizeSketch(sk, i));
    if (next.selectedId) s.selectedId = next.selectedId;
    if (next.selectedType) s.selectedType = next.selectedType;
    if (Array.isArray(next.hiddenIds)) updateHiddenArtifacts(next.hiddenIds);
    s.contextBarHidden = true;
    setUndoToast(null);
    persistState('REDO');
    scheduleRender();
  }, [persistState, scheduleRender, updateHiddenArtifacts]);

  const selectLayoutMode = useCallback(
    (mode: LayoutMode) => {
      setOpenDropdown(null);
      const s = stateRef.current;
      s.layoutMode = mode;
      const ctx = canvasRef.current?.getContext('2d');
      if (ctx && mode !== 'manual') {
        pushHistory(`Layout: ${mode}`);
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
      pushHistory(`Tidy (${mode})`);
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

  const applyColorToSelected = useCallback(
    (hex: string) => {
      const s = stateRef.current;
      const sel = getSelectedItem();
      if (!sel || s.selectedType === 'sketch') return;
      pushHistory();
      (sel as MindmapNode | YantraStickyNote).accent = hex;
      if (s.selectedType === 'node' && cascadeColorToChildren) {
        const descendants = getDescendantNodes(s.nodes, sel.id);
        for (const desc of descendants) {
          desc.accent = hex;
        }
      }
      persistState(
        s.selectedType === 'node' && cascadeColorToChildren
          ? 'BRANCH COLOR APPLIED'
          : 'NODE COLOR APPLIED'
      );
      scheduleRender();
    },
    [cascadeColorToChildren, getSelectedItem, persistState, pushHistory, scheduleRender]
  );

  const setFillModeForSelected = useCallback(
    (mode: 'outline' | 'solid') => {
      const s = stateRef.current;
      const sel = getSelectedItem();
      if (!sel || s.selectedType !== 'node') return;
      pushHistory();
      const node = sel as MindmapNode;
      node.fillMode = mode;
      if (cascadeColorToChildren) {
        for (const desc of getDescendantNodes(s.nodes, node.id)) {
          desc.fillMode = mode;
        }
      }
      persistState(mode === 'solid' ? 'FILL: SOLID' : 'FILL: OUTLINE');
      scheduleRender();
    },
    [cascadeColorToChildren, getSelectedItem, persistState, pushHistory, scheduleRender]
  );

  const harmonizeBranchStyle = useCallback(() => {
    const s = stateRef.current;
    const sel = getSelectedItem();
    if (!sel || s.selectedType !== 'node') return;
    const parent = sel as MindmapNode;
    const descendants = getDescendantNodes(s.nodes, parent.id);
    if (!descendants.length) {
      setSyncStatus('NO CHILDREN UNDER NODE');
      return;
    }
    pushHistory();
    for (const desc of descendants) {
      desc.accent = parent.accent;
      desc.fillMode = parent.fillMode;
      desc.fontSize = parent.fontSize;
      desc.bold = parent.bold;
      desc.italic = parent.italic;
      desc.underline = parent.underline;
      desc.textAlign = parent.textAlign;
      desc.verticalAlign = parent.verticalAlign;
    }
    setUndoToast({ id: Date.now(), label: `Unified ${descendants.length} child node(s)` });
    persistState(`UNIFIED ${descendants.length} CHILD NODE(S)`);
    scheduleRender();
  }, [getSelectedItem, persistState, pushHistory, scheduleRender]);

  const saveLocalMM = useCallback(() => {
    setOpenDropdown(null);
    persistState();
    archiveToRecents();
    const s = stateRef.current;
    const xml = serializeWorkbookToMM(s, hiddenArtifactIdsRef.current, workbookTabs);
    const filename = `${getRootSlug(s)}.mm`;
    downloadFile(xml, filename, 'application/xml');
    setSyncStatus(
      workbookTabs.length > 1
        ? `SAVED WORKBOOK (${workbookTabs.length} TABS): ${filename}`
        : `SAVED LOCAL: ${filename}`
    );
  }, [archiveToRecents, persistState, workbookTabs]);

  const saveSingleTabLocalMM = useCallback(() => {
    setOpenDropdown(null);
    persistState();
    const s = stateRef.current;
    const xml = serializeMMWithHidden(s, hiddenArtifactIdsRef.current);
    const filename = `${getRootSlug(s)}-tab.mm`;
    downloadFile(xml, filename, 'application/xml');
    setSyncStatus(`SAVED SINGLE TAB: ${filename}`);
  }, [persistState]);

  const startBlankMap = useCallback(() => {
    archiveToRecents();
    historyByTabRef.current = {};
    redoByTabRef.current = {};
    setUndoToast(null);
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
    commitWorkbookTabs(freshTabs);
    setActiveTabId(s.mapId);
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
      const s = stateRef.current;
      const embeddedWorkbook = fileName.endsWith('.json') ? null : extractWorkbookFromMM(text);

      if (embeddedWorkbook && embeddedWorkbook.tabs.length > 1) {
        const targetTab =
          embeddedWorkbook.tabs.find((t) => t.id === embeddedWorkbook.activeId) ||
          embeddedWorkbook.tabs[0];
        const parsed = parseMMString(targetTab.mm, s.palette);
        if (!parsed) throw new Error('Could not parse workbook XML.');
        s.mapId = targetTab.id;
        s.nodes = parsed.nodes;
        s.stickies = parsed.stickies;
        s.sketches = parsed.sketches;
        s.mapTitle = parsed.mapTitle || targetTab.title;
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
        const restoredHidden = extractHiddenIdsFromMM(targetTab.mm);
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

        const loadedTabs: WorkbookTab[] = embeddedWorkbook.tabs.map((t) =>
          t.id === targetTab.id
            ? {
                ...t,
                title: s.mapTitle || t.title,
                cloudFileId: s.cloudFileId,
                cloudFileName: fileName,
              }
            : t
        );
        commitWorkbookTabs(loadedTabs);
        setActiveTabId(targetTab.id);
        try {
          localStorage.setItem(STORAGE_KEY_MM, targetTab.mm);
          localStorage.setItem(
            STORAGE_KEY_META,
            JSON.stringify({ mapId: s.mapId, palette: s.palette })
          );
        } catch {
          // ignore
        }
        setUndoToast(null);
        setSyncStatus(`LOADED WORKBOOK: ${fileName} (${loadedTabs.length} TABS)`);
        bumpUi();
        fitMapToViewport();
        return;
      }

      pushHistory();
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

      // Sync single-map load into workbookTabs cleanly
      const singleMM = serializeMMWithHidden(s, restoredHidden);
      const singleTab: WorkbookTab = {
        id: s.mapId,
        title: s.mapTitle || fileName.replace(/\.(mm|opml|json)$/i, ''),
        mm: singleMM,
        cloudFileId: s.cloudFileId,
        cloudFileName: fileName,
      };
      commitWorkbookTabs([singleTab]);
      setActiveTabId(s.mapId);
      persistState(`LOADED: ${fileName}`);
      fitMapToViewport();
    },
    [archiveToRecents, bumpUi, fitMapToViewport, persistState, pushHistory, updateHiddenArtifacts]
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
        const xml = serializeWorkbookToMM(s, hiddenArtifactIdsRef.current, workbookTabs);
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
        persistState(
          workbookTabs.length > 1
            ? `SAVED WORKBOOK (${workbookTabs.length} TABS): ${saved.name}`
            : `SAVED TO CLOUD: ${saved.name}`
        );
        setCloudDirty(false);
        await refreshCloudFolder(cloudProvider, folderId);
      } catch (err) {
        setCloudError(err instanceof Error ? err.message : 'Could not save to cloud.');
      } finally {
        setCloudLoading(false);
      }
    },
    [cloudFilename, cloudFolderStack, cloudProvider, persistState, refreshCloudFolder, workbookTabs]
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
      const prevTabId = s.mapId;
      const prevTabTitle = s.mapTitle;
      const latestTabs = workbookTabsRef.current;
      const targetTab = latestTabs.find((t) => t.id === tab.id) || tab;

      if (targetTab.id !== prevTabId) {
        const outgoingMM = serializeMMWithHidden(s, hiddenArtifactIdsRef.current);
        const syncedTabs = latestTabs.map((t) =>
          t.id === prevTabId
            ? { ...t, title: prevTabTitle || t.title, mm: outgoingMM }
            : t
        );
        commitWorkbookTabs(syncedTabs);
      }

      const parsed = parseMMString(targetTab.mm, s.palette);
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
        try {
          localStorage.setItem(STORAGE_KEY_MM, tab.mm);
          localStorage.setItem(
            STORAGE_KEY_META,
            JSON.stringify({ mapId: s.mapId, palette: s.palette })
          );
        } catch {
          // ignore
        }
        setSyncStatus(`TAB: ${s.mapTitle}`);
        bumpUi();
        fitMapToViewport();
      }
    },
    [bumpUi, commitWorkbookTabs, fitMapToViewport, updateHiddenArtifacts]
  );

  const archiveTabToRecents = useCallback((tab: WorkbookTab) => {
    try {
      const s = stateRef.current;
      const isCurrent = tab.id === s.mapId;
      const mm = isCurrent ? serializeMMWithHidden(s, hiddenArtifactIdsRef.current) : tab.mm;
      const title = isCurrent ? (s.mapTitle || tab.title) : tab.title;
      const nodeCount = isCurrent
        ? s.nodes.length
        : Math.max(1, (mm.match(/<node\b/gi) || []).length);
      const recents = JSON.parse(localStorage.getItem(STORAGE_KEY_RECENTS) || '[]') as RecentMapEntry[];
      const filtered = recents.filter((r) => r.id !== tab.id && r.title !== title);
      filtered.unshift({
        id: tab.id,
        title: title || 'Untitled Mindmap',
        nodeCount,
        updatedAt: new Date().toLocaleString(),
        mm,
      });
      localStorage.setItem(STORAGE_KEY_RECENTS, JSON.stringify(filtered.slice(0, 12)));
    } catch {
      // ignore
    }
  }, []);

  const saveTabLocalMM = useCallback((tab: WorkbookTab) => {
    const s = stateRef.current;
    const isCurrent = tab.id === s.mapId;
    const xml = isCurrent ? serializeMMWithHidden(s, hiddenArtifactIdsRef.current) : tab.mm;
    const rawTitle = isCurrent ? (s.mapTitle || tab.title) : tab.title;
    const slug =
      rawTitle
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'mindmap';
    downloadFile(xml, `${slug}.mm`, 'application/xml');
    setSyncStatus(`SAVED LOCAL: ${slug}.mm`);
  }, []);

  const closeWorkbookTab = useCallback(
    (tabId: string) => {
      const currentTabs = workbookTabsRef.current;
      const targetTab = currentTabs.find((t) => t.id === tabId);
      if (targetTab) archiveTabToRecents(targetTab);
      if (currentTabs.length <= 1) {
        startBlankMap();
        return;
      }
      const idx = currentTabs.findIndex((t) => t.id === tabId);
      const remaining = currentTabs.filter((t) => t.id !== tabId);
      commitWorkbookTabs(remaining);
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
    [activeTabId, archiveTabToRecents, commitWorkbookTabs, fitMapToViewport, startBlankMap, updateHiddenArtifacts]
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
    commitWorkbookTabs([...workbookTabsRef.current, newTab]);
    switchWorkbookTab(newTab);
  }, [commitWorkbookTabs, switchWorkbookTab]);

  const handleStopImport = useCallback(() => {
    if (importAbortRef.current) {
      importAbortRef.current.abort();
      importAbortRef.current = null;
    }
    setDocBusy(null);
    setDocAiError('Stopped by user.');
  }, []);

  const closeDocModal = useCallback(() => {
    if (importAbortRef.current) {
      importAbortRef.current.abort();
      importAbortRef.current = null;
    }
    setDocModalOpen(false);
    setCloudLibraryOpen(false);
    setDocStep('input');
    setDocAiError(null);
    setDocBusy(null);
  }, []);

  const activeLibraryDoc = libraryDocs.find((d) => d.id === selectedLibraryDocId) || null;
  const activeLibraryPass =
    activeLibraryDoc?.passes.find((p) => p.id === selectedPassId) ||
    activeLibraryDoc?.passes[0] ||
    null;

  const handleSelectLibraryDoc = useCallback((doc: MandalaLibraryDocument) => {
    setDocAiError(null);
    setSelectedLibraryDocId(doc.id);
    setDocFileName(doc.docName);
    setDocFileStatus(doc.docSummary || `${doc.docName} (${doc.passes.length} saved pass(es))`);
    setDocSourceText(doc.extractedText || '');
    const firstPass = doc.passes[0] || null;
    setSelectedPassId(firstPass ? firstPass.id : '');
    if (firstPass) {
      setDocTopicQuery(firstPass.topicQuery);
      setDocMaxBuckets(firstPass.maxBuckets || 2);
      setDocMatches(firstPass.matches.map((m) => ({ ...m })));
    } else {
      setDocTopicQuery('');
      setDocMatches([]);
    }
    setDocStep('input');
  }, []);

  const handleStartNewTopicPassOnDoc = useCallback((doc: MandalaLibraryDocument) => {
    setDocAiError(null);
    setSelectedLibraryDocId(doc.id);
    setDocFileName(doc.docName);
    setDocFileStatus(
      doc.extractedText
        ? `Using stored text for ${doc.docName} (${Math.round(doc.extractedText.length / 1000)}k chars) — ready for new topic pass`
        : `${doc.docName} (no stored text — upload file if running a new scan)`
    );
    setDocSourceText(doc.extractedText || '');
    setSelectedPassId('');
    setDocTopicQuery('');
    setDocMatches([]);
    setDocStep('input');
  }, []);

  const handleLoadPassIntoStep2 = useCallback((doc: MandalaLibraryDocument, pass: MandalaTopicPass) => {
    setDocAiError(null);
    setSelectedLibraryDocId(doc.id);
    setSelectedPassId(pass.id);
    setDocFileName(doc.docName);
    setDocFileStatus(doc.docSummary);
    setDocSourceText(doc.extractedText || '');
    setDocTopicQuery(pass.topicQuery);
    setDocMaxBuckets(pass.maxBuckets || 2);
    setDocMatches(pass.matches.map((m) => ({ ...m })));
    setDocStep('confirm');
  }, []);

  const handleRenameLibraryDoc = useCallback(async (doc: MandalaLibraryDocument) => {
    const nextName = window.prompt('Rename saved document:', doc.docName);
    if (!nextName || !nextName.trim() || nextName.trim() === doc.docName) return;
    const updated = await saveLibraryDocument({ ...doc, docName: nextName.trim() });
    setLibraryDocs((prev) => prev.map((d) => (d.id === updated.id ? updated : d)));
    setDocFileName(updated.docName);
    setSyncStatus(`RENAMED DOC: ${updated.docName}`);
  }, []);

  const handleDeleteLibraryDoc = useCallback(async (doc: MandalaLibraryDocument) => {
    if (!window.confirm(`Delete "${doc.docName}" and all ${doc.passes.length} saved pass(es) from local library?`)) {
      return;
    }
    await deleteLibraryDocument(doc.id);
    const remaining = libraryDocs.filter((d) => d.id !== doc.id);
    setLibraryDocs(remaining);
    const nextDoc = remaining[0] || null;
    if (nextDoc) {
      handleSelectLibraryDoc(nextDoc);
    } else {
      setSelectedLibraryDocId('');
      setSelectedPassId('');
      setDocSourceText('');
      setDocFileName('');
      setDocMatches([]);
      setDocStep('input');
      setDocFileStatus('Supports .md, .txt, .docx, and 200+ page .pdf (Full Document)');
    }
    setSyncStatus(`DELETED DOC: ${doc.docName}`);
  }, [handleSelectLibraryDoc, libraryDocs]);

  const handleRenameLibraryPass = useCallback(async (doc: MandalaLibraryDocument, pass: MandalaTopicPass) => {
    const nextName = window.prompt('Rename topic pass:', pass.passName);
    if (!nextName || !nextName.trim() || nextName.trim() === pass.passName) return;
    const updatedPasses = doc.passes.map((p) =>
      p.id === pass.id ? { ...p, passName: nextName.trim() } : p
    );
    const updatedDoc = await saveLibraryDocument({ ...doc, passes: updatedPasses });
    setLibraryDocs((prev) => prev.map((d) => (d.id === updatedDoc.id ? updatedDoc : d)));
    setSyncStatus(`RENAMED PASS: ${nextName.trim()}`);
  }, []);

  const handleDeleteLibraryPass = useCallback(async (doc: MandalaLibraryDocument, pass: MandalaTopicPass) => {
    if (!window.confirm(`Delete topic pass "${pass.passName}" from "${doc.docName}"?`)) return;
    const updatedPasses = doc.passes.filter((p) => p.id !== pass.id);
    const updatedDoc = await saveLibraryDocument({ ...doc, passes: updatedPasses });
    setLibraryDocs((prev) => prev.map((d) => (d.id === updatedDoc.id ? updatedDoc : d)));
    const nextPass = updatedPasses[0] || null;
    setSelectedPassId(nextPass ? nextPass.id : '');
    if (nextPass) {
      setDocMatches(nextPass.matches.map((m) => ({ ...m })));
    } else {
      setDocMatches([]);
      setDocStep('input');
    }
    setSyncStatus(`DELETED PASS: ${pass.passName}`);
  }, []);

  const handleExportLibraryDocFile = useCallback((doc: MandalaLibraryDocument) => {
    const savedName = exportLibraryDocumentToFile(doc);
    setSyncStatus(`SAVED DOC BUNDLE: ${savedName}`);
  }, []);

  const handleImportLibraryDocFile = useCallback((file: File) => {
    const reader = new FileReader();
    reader.onload = async (ev) => {
      try {
        const parsed = parseLibraryDocumentFile(String(ev.target?.result || ''), file.name);
        const saved = await saveLibraryDocument(parsed);
        setLibraryDocs((prev) => [saved, ...prev.filter((d) => d.id !== saved.id)]);
        handleSelectLibraryDoc(saved);
        if (saved.passes.length) {
          handleLoadPassIntoStep2(saved, saved.passes[0]);
        }
        setSyncStatus(`IMPORTED DOC: ${saved.docName}`);
      } catch (err) {
        setDocAiError(err instanceof Error ? err.message : 'Could not open document bundle.');
      }
    };
    reader.readAsText(file);
  }, [handleLoadPassIntoStep2, handleSelectLibraryDoc]);

  const handleSyncDocToCloud = useCallback(async (doc: MandalaLibraryDocument) => {
    if (!isOnline) {
      setDocAiError('Internet connection required to sync Document Library to Cloud.');
      return;
    }
    setDocAiError(null);
    setDocBusy(`Syncing "${doc.docName}" + ${doc.passes.length} pass(es) to Cloud…`);
    try {
      const synced = await syncLibraryDocumentToCloud(doc);
      setLibraryDocs((prev) => prev.map((d) => (d.id === synced.id ? synced : d)));
      setSyncStatus(`SYNCED DOC TO CLOUD: ${synced.docName}`);
    } catch (err) {
      setDocAiError(err instanceof Error ? err.message : 'Cloud sync failed.');
    } finally {
      setDocBusy(null);
    }
  }, [isOnline]);

  const handleOpenCloudLibraryPicker = useCallback(async () => {
    if (!isOnline) {
      setDocAiError('Internet connection required to list Cloud documents.');
      return;
    }
    setDocAiError(null);
    setDocBusy('Checking Cloud Mandala-Scans library…');
    try {
      const entries = await listCloudLibraryDocuments();
      setCloudLibraryList(entries);
      setCloudLibraryOpen(true);
      if (!entries.length) {
        setDocAiError('No synced documents found in Cloud Mandala-Scans folder yet.');
      }
    } catch (err) {
      setDocAiError(err instanceof Error ? err.message : 'Could not list Cloud documents.');
    } finally {
      setDocBusy(null);
    }
  }, [isOnline]);

  const handlePullCloudLibraryDoc = useCallback(async (entry: CloudLibraryIndexEntry) => {
    setDocAiError(null);
    setDocBusy(`Downloading "${entry.docName}" from Cloud…`);
    try {
      const pulled = await pullLibraryDocumentFromCloud(entry);
      setLibraryDocs((prev) => [pulled, ...prev.filter((d) => d.id !== pulled.id)]);
      setCloudLibraryOpen(false);
      handleSelectLibraryDoc(pulled);
      if (pulled.passes.length) {
        handleLoadPassIntoStep2(pulled, pulled.passes[0]);
      }
      setSyncStatus(`PULLED FROM CLOUD: ${pulled.docName}`);
    } catch (err) {
      setDocAiError(err instanceof Error ? err.message : 'Could not pull document from Cloud.');
    } finally {
      setDocBusy(null);
    }
  }, [handleLoadPassIntoStep2, handleSelectLibraryDoc]);

  // Pass 1: Online-Only AI Semantic Scan — Saves Document + Named Pass into IndexedDB Library
  const handleScanDocument = useCallback(async () => {
    setDocAiError(null);
    if (!isOnline) {
      setDocAiError('Internet connection required for the AI model to analyze documents.');
      return;
    }
    if (!docSourceText.trim()) {
      setDocAiError('Upload a document, pick a saved document from your library, or paste text first.');
      return;
    }
    const scanModel = resolveMandalaStageModel('scan');
    if (!scanModel) {
      setKeyVaultModalOpen(true);
      setDocAiError('No runnable Kosh model configured. Unlock your Key Vault and assign models in 🔑 Keys & AI.');
      return;
    }

    const controller = new AbortController();
    importAbortRef.current = controller;
    const effectiveBuckets = docTargetMode === 'tabs' ? docMaxBuckets : 1;
    const modelLabel = scanModel.model.label || scanModel.model.id;
    setDocBusy(`Starting AI semantic scan with ${modelLabel}…`);
    try {
      const found = await aiScanDocumentForTopics(
        docSourceText,
        docTopicQuery,
        scanModel.model.id,
        {
          maxBuckets: effectiveBuckets,
          signal: controller.signal,
          onProgress: (msg) => setDocBusy(msg),
        }
      );
      setDocMatches(found);
      setDocStep('confirm');
      if (found.length) {
        const resolvedDocName = (docFileName || activeLibraryDoc?.docName || 'Pasted Document').trim();
        const passLabel =
          docTopicQuery.trim().slice(0, 44) ||
          found[0].queryTopic ||
          `Pass ${(activeLibraryDoc?.passes.length || 0) + 1}`;
        const newPass: MandalaTopicPass = {
          id: `pass_${Date.now()}`,
          passName: passLabel,
          topicQuery: docTopicQuery,
          maxBuckets: effectiveBuckets,
          scanModelLabel: modelLabel,
          createdAt: new Date().toLocaleString(),
          matches: found,
        };

        const existingDoc =
          libraryDocs.find((d) => d.id === selectedLibraryDocId) ||
          libraryDocs.find((d) => d.docName.toLowerCase() === resolvedDocName.toLowerCase());

        const nextDocRecord: MandalaLibraryDocument = existingDoc
          ? {
              ...existingDoc,
              docName: resolvedDocName,
              docSummary: docFileStatus || existingDoc.docSummary,
              extractedText: docSourceText || existingDoc.extractedText,
              passes: [
                newPass,
                ...existingDoc.passes.filter(
                  (p) => p.passName.toLowerCase() !== passLabel.toLowerCase()
                ),
              ],
            }
          : {
              id: `doc_${Date.now()}`,
              docName: resolvedDocName,
              docSummary: docFileStatus,
              extractedText: docSourceText,
              updatedAt: new Date().toLocaleString(),
              passes: [newPass],
            };

        const savedDoc = await saveLibraryDocument(nextDocRecord);
        setLibraryDocs((prev) => [savedDoc, ...prev.filter((d) => d.id !== savedDoc.id)]);
        setSelectedLibraryDocId(savedDoc.id);
        setSelectedPassId(newPass.id);
      } else {
        setDocAiError('The AI model did not find sections matching that description. Try broadening your request.');
      }
    } catch (err) {
      setDocAiError(err instanceof Error ? err.message : 'AI scan failed.');
    } finally {
      if (importAbortRef.current === controller) importAbortRef.current = null;
      setDocBusy(null);
    }
  }, [
    activeLibraryDoc,
    docFileName,
    docFileStatus,
    docMaxBuckets,
    docSourceText,
    docTargetMode,
    docTopicQuery,
    isOnline,
    libraryDocs,
    selectedLibraryDocId,
  ]);

  // Pass 2: Online-Only AI Content Tree -> Smart Mindmap (True Theme Partitioning + Duplicate Tab Safeguard)
  const handleRunDocImport = useCallback(async () => {
    setDocAiError(null);
    if (!isOnline) {
      setDocAiError('Internet connection required for the AI model to analyze documents.');
      return;
    }
    const synthModel = resolveMandalaStageModel('synthesize') || resolveMandalaStageModel('scan');
    if (!synthModel) {
      setKeyVaultModalOpen(true);
      setDocAiError('No runnable Kosh model configured. Unlock your Key Vault and assign models in 🔑 Keys & AI.');
      return;
    }
    const rawConfirmed = docMatches.filter((m) => m.confirmed);
    if (!rawConfirmed.length) {
      setDocAiError('Select at least one confirmed section to build.');
      return;
    }

    // Persist any checkbox toggles back into the active library pass
    if (activeLibraryDoc && activeLibraryPass) {
      const updatedPasses = activeLibraryDoc.passes.map((p) =>
        p.id === activeLibraryPass.id
          ? {
              ...p,
              maxBuckets: docTargetMode === 'tabs' ? docMaxBuckets : 1,
              matches: docMatches,
            }
          : p
      );
      void saveLibraryDocument({ ...activeLibraryDoc, passes: updatedPasses })
        .then((savedDoc) => {
          setLibraryDocs((prev) => prev.map((d) => (d.id === savedDoc.id ? savedDoc : d)));
        })
        .catch(() => {});
    }

    const fallbackName =
      docTopicQuery.trim().split(/[,\n]+/)[0]?.trim().slice(0, 32) ||
      rawConfirmed[0].queryTopic ||
      'Document Summary';

    const s = stateRef.current;
    const ctx = canvasRef.current?.getContext('2d');
    const controller = new AbortController();
    importAbortRef.current = controller;

    try {
      if (docTargetMode === 'tabs') {
        let partitioned: ScannedSectionMatch[] = rawConfirmed;
        if (docMaxBuckets > 1) {
          setDocBusy(`Partitioning ${rawConfirmed.length} sections into up to ${docMaxBuckets} distinct maps…`);
          partitioned = await aiPartitionMatchesIntoThemes(
            rawConfirmed,
            docMaxBuckets,
            synthModel.model.id,
            fallbackName,
            controller.signal
          );
        } else {
          partitioned = consolidateMatches(rawConfirmed, 1, fallbackName);
        }

        const grouped = new Map<string, ScannedSectionMatch[]>();
        for (const m of partitioned) {
          const list = grouped.get(m.queryTopic) || [];
          list.push(m);
          grouped.set(m.queryTopic, list);
        }

        const createdTabs: WorkbookTab[] = [];
        const allMapTopics = Array.from(grouped.keys());
        const coveredBranchTitles: string[] = [];
        let tabIdx = 0;
        for (const [topic, items] of grouped.entries()) {
          if (controller.signal.aborted) throw new Error('Stopped by user.');
          tabIdx += 1;
          const siblingTitles = allMapTopics.filter((t) => t !== topic);
          setDocBusy(`AI building ${docMaxDepth}-level map ${tabIdx} of ${grouped.size}: "${topic}"…`);
          const nodes = await aiBuildSmartTree(
            topic,
            items,
            synthModel.model.id,
            s.palette,
            {
              maxDepth: docMaxDepth,
              branchWidth: docBranchWidth,
              autoFold: docAutoFold,
              siblingMapTitles: siblingTitles,
              excludedBranchTitles: coveredBranchTitles,
              signal: controller.signal,
            }
          );
          for (const gn of nodes) {
            if (gn.parentId) {
              const cleanBranch = gn.text.replace(/\n/g, ' ').trim();
              if (cleanBranch && !coveredBranchTitles.includes(cleanBranch)) {
                coveredBranchTitles.push(cleanBranch);
              }
            }
          }
          if (ctx) applyAutoLayout(ctx, nodes, s.palette, 'radial');
          const tabId = `tab_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          const tabState: MindmapState = {
            ...s,
            mapId: tabId,
            mapTitle: topic,
            mapSubtitle: `AI Extracted (${nodes.length} nodes · ${docMaxDepth} levels)`,
            layoutMode: 'manual',
            nodes,
            stickies: [],
            sketches: [],
            cloudFileId: null,
            cloudFileName: null,
          };
          createdTabs.push({ id: tabId, title: topic, mm: serializeMMWithHidden(tabState, []) });
        }

        if (createdTabs.length > 0) {
          const currentTabs = workbookTabsRef.current;
          const existingTitles = new Set(currentTabs.map((t) => t.title.trim().toLowerCase()));
          const hasCollision = createdTabs.some((ct) => existingTitles.has(ct.title.trim().toLowerCase()));
          let replaceExisting = false;
          if (hasCollision) {
            replaceExisting = window.confirm(
              'A workbook tab with this name already exists.\n\nClick OK to REPLACE the existing tab(s), or Cancel to create new versioned tab(s) (v2).'
            );
          }

          let nextTabs = [...currentTabs];
          const finalCreated: WorkbookTab[] = [];

          for (const ct of createdTabs) {
            const matchIdx = nextTabs.findIndex(
              (t) => t.title.trim().toLowerCase() === ct.title.trim().toLowerCase()
            );
            if (matchIdx !== -1 && replaceExisting) {
              archiveTabToRecents(nextTabs[matchIdx]);
              const replaced: WorkbookTab = { ...ct, id: nextTabs[matchIdx].id };
              nextTabs[matchIdx] = replaced;
              finalCreated.push(replaced);
            } else if (matchIdx !== -1 && !replaceExisting) {
              let ver = 2;
              let candidateTitle = `${ct.title} (v${ver})`;
              while (nextTabs.some((t) => t.title.trim().toLowerCase() === candidateTitle.toLowerCase())) {
                ver += 1;
                candidateTitle = `${ct.title} (v${ver})`;
              }
              const parsed = parseMMString(ct.mm, s.palette);
              let updatedMM = ct.mm;
              if (parsed) {
                const tempState: MindmapState = {
                  ...s,
                  mapId: ct.id,
                  mapTitle: candidateTitle,
                  mapSubtitle: parsed.mapSubtitle,
                  layoutMode: parsed.layoutMode || 'radial',
                  nodes: parsed.nodes,
                  stickies: parsed.stickies,
                  sketches: parsed.sketches,
                };
                updatedMM = serializeMMWithHidden(tempState, []);
              }
              const versioned: WorkbookTab = { ...ct, title: candidateTitle, mm: updatedMM };
              nextTabs.push(versioned);
              finalCreated.push(versioned);
            } else {
              nextTabs.push(ct);
              finalCreated.push(ct);
            }
          }

          commitWorkbookTabs(nextTabs);
          closeDocModal();
          switchWorkbookTab(finalCreated[0]);
          setSyncStatus(`AI BUILT ${finalCreated.length} WORKBOOK TAB(S)`);
          return;
        }
      }

      // Single-map mode (Replace Map or Attach to Selected Node)
      setDocBusy(`AI synthesizing ${docMaxDepth}-level map with ${synthModel.model.label || synthModel.model.id}…`);
      const generated = await aiBuildSmartTree(
        fallbackName,
        rawConfirmed,
        synthModel.model.id,
        s.palette,
        {
          maxDepth: docMaxDepth,
          branchWidth: docBranchWidth,
          autoFold: docAutoFold,
          signal: controller.signal,
        }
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
        s.mapSubtitle = `AI Extracted (${generated.length} nodes · ${docMaxDepth} levels)`;
        s.selectedId = generated[0].id;
        s.selectedType = 'node';
        s.cloudFileId = null;
        s.cloudFileName = null;
        updateHiddenArtifacts([]);
      }
      if (ctx) applyAutoLayout(ctx, s.nodes, s.palette, 'radial');
      s.layoutMode = 'manual';
      closeDocModal();
      persistState(`AI BUILT (${generated.length} NODES)`);
      fitMapToViewport();
    } catch (err) {
      setDocAiError(err instanceof Error ? err.message : 'AI map generation failed.');
    } finally {
      if (importAbortRef.current === controller) importAbortRef.current = null;
      setDocBusy(null);
    }
  }, [
    activeLibraryDoc,
    activeLibraryPass,
    archiveTabToRecents,
    archiveToRecents,
    closeDocModal,
    docAutoFold,
    docBranchWidth,
    docMatches,
    docMaxBuckets,
    docMaxDepth,
    docTargetMode,
    docTopicQuery,
    fitMapToViewport,
    isOnline,
    persistState,
    pushHistory,
    switchWorkbookTab,
    updateHiddenArtifacts,
    workbookTabs,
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
          setUndoToast({ id: Date.now(), label: `Linked to ${target.text.replace(/\n/g, ' ').slice(0, 22)}` });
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
      setDetailPopoverNodeId(null);
      setColorPopoverOpen(false);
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
        if (candidateRef.current.type === 'node') {
          s.layoutMode = 'manual';
        }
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
        // Drag-to-Reparent detection (skip central root and own descendants)
        if (candidateRef.current.type === 'node') {
          const draggedNode = item as MindmapNode;
          if (draggedNode.parentId) {
            const ctx = canvasRef.current?.getContext('2d');
            let foundTarget: string | null = null;
            if (ctx) {
              const pad = Math.max(10, 16 / s.scale);
              const visibleNodes = s.nodes.filter((n) => isNodeVisible(s.nodes, n));
              for (let i = visibleNodes.length - 1; i >= 0; i--) {
                const n = visibleNodes[i];
                if (n.id === draggedNode.id || n.id === draggedNode.parentId) continue;
                if (isDescendantOf(s.nodes, n.id, draggedNode.id)) continue;
                const b = n._bounds || (() => {
                  const { w, h } = computeNodeLayout(ctx, n, s.palette);
                  return { x: n.x - w / 2, y: n.y - h / 2, w, h };
                })();
                if (
                  world.x >= b.x - pad &&
                  world.x <= b.x + b.w + pad &&
                  world.y >= b.y - pad &&
                  world.y <= b.y + b.h + pad
                ) {
                  foundTarget = n.id;
                  break;
                }
              }
            }
            dragDropTargetIdRef.current = foundTarget;
          } else {
            dragDropTargetIdRef.current = null;
          }
        } else {
          dragDropTargetIdRef.current = null;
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
        const dropTargetId = dragDropTargetIdRef.current;
        if (dropTargetId && candidateRef.current.type === 'node') {
          const s = stateRef.current;
          const draggedNode = candidateRef.current.item as MindmapNode;
          const targetNode = s.nodes.find((n) => n.id === dropTargetId);
          if (
            targetNode &&
            draggedNode.parentId &&
            targetNode.id !== draggedNode.id &&
            !isDescendantOf(s.nodes, targetNode.id, draggedNode.id)
          ) {
            draggedNode.parentId = targetNode.id;
            targetNode.collapsed = false;
            // Inherit receiver branch accent color cleanly to avoid random colors after reparenting
            if (targetNode.parentId) {
              draggedNode.accent = targetNode.accent;
              for (const desc of getDescendantNodes(s.nodes, draggedNode.id)) {
                desc.accent = targetNode.accent;
              }
            }
            const ctx = canvasRef.current?.getContext('2d');
            if (ctx && s.layoutMode !== 'manual') {
              applyAutoLayout(ctx, s.nodes, s.palette, s.layoutMode);
            }
            setUndoToast({ id: Date.now(), label: `Moved under ${targetNode.text.replace(/\n/g, ' ').slice(0, 22)}` });
            persistState(`MOVED UNDER: ${targetNode.text.replace(/\n/g, ' ').slice(0, 20)}`);
          } else {
            persistState();
          }
        } else {
          persistState();
        }
      }
      dragDropTargetIdRef.current = null;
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
      if (editingItem || tag === 'INPUT' || tag === 'TEXTAREA' || cloudModalOpen || docModalOpen || closeModalOpen || sketchModal.open || keyVaultModalOpen || pendingCloseTab) {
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
        setDetailPopoverNodeId(null);
        setColorPopoverOpen(false);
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
  const vaultSummary = getMandalaVaultSummary();
  const mandalaWalletSummary = vaultSummary.isUnlocked ? getMandalaWalletSummary() : null;
  const mandalaProviderWallets = vaultSummary.isUnlocked ? getMandalaProviderWallets() : {};
  const mandalaRecentLedger = vaultSummary.isUnlocked ? getMandalaWalletLedger(5) : [];
  const mandalaKeyedProviderIds = vaultSummary.isUnlocked
    ? Array.from(
        new Set([...yantraVault.getConfiguredLabIds(), ...Object.keys(mandalaProviderWallets)])
      )
    : [];

  const handleChangeGoal = (nextGoal: RoutingGoal) => {
    setProcessingGoal(nextGoal);
    saveMandalaProcessingGoal(nextGoal);
  };

  const formatMandalaProviderTitle = (labId: string, w?: ProviderWalletState): string => {
    const low = labId.toLowerCase();
    if (low.includes('openrouter')) return 'OpenRouter';
    if (low.includes('sarvam')) return 'Sarvam AI';
    if (low.includes('google') || low.includes('gemini')) return 'Google Gemini';
    if (low.includes('anthropic')) return 'Anthropic';
    if (low.includes('openai')) return 'OpenAI';
    if (low.includes('subq')) return 'SubQ';
    const raw = (w?.label || labId || '').trim();
    return !raw || /^sk-or-/i.test(raw) ? labId : raw;
  };

  const formatMandalaWalletPeek = (
    w?: ProviderWalletState
  ): { primary: string; secondary: string } => {
    if (!w) return { primary: 'Spend tracking', secondary: 'Set balance in Keys & AI' };
    if (w.exhausted) return { primary: '⚠ 0.00 (402)', secondary: 'Top up required' };
    if (w.mode === 'live_api') {
      const capTag = w.limitReset ? ` (${w.limitReset})` : '';
      const primary =
        typeof w.remainingUsd === 'number'
          ? `$${w.remainingUsd.toFixed(4)} left${capTag}`
          : w.isFreeTier
          ? 'Free Tier'
          : 'Pay-as-you-go';
      const today =
        typeof w.spentTodayUsd === 'number' ? ` · $${w.spentTodayUsd.toFixed(4)} today` : '';
      return { primary, secondary: `$${w.spentTotalUsd.toFixed(4)} total${today}` };
    }
    if (w.mode === 'self_tracked' && typeof w.remainingInCurrency === 'number') {
      const pol = w.resetPolicy === 'monthly_reset' ? ' · Monthly' : '';
      if (w.currency === 'CREDITS') {
        return {
          primary: `${w.remainingInCurrency.toLocaleString()} credits left`,
          secondary: `$${w.spentTotalUsd.toFixed(4)} spent${pol}`,
        };
      }
      if (w.currency === 'MINUTES') {
        return {
          primary: `${w.remainingInCurrency.toFixed(1)} min left`,
          secondary: `$${w.spentTotalUsd.toFixed(4)} spent${pol}`,
        };
      }
      const sym = w.currency === 'INR' ? '₹' : '$';
      const spent =
        w.currency === 'INR'
          ? `₹${(w.spentTotalUsd * 85).toFixed(2)} spent`
          : `$${w.spentTotalUsd.toFixed(4)} spent`;
      return {
        primary: `${sym}${w.remainingInCurrency.toFixed(w.currency === 'INR' ? 2 : 4)} left`,
        secondary: `${spent}${pol}`,
      };
    }
    return {
      primary: `$${w.spentTotalUsd.toFixed(5)} spent`,
      secondary: `~₹${(w.spentTotalUsd * 85).toFixed(2)} · no balance cap`,
    };
  };
  const resolvedScanModel = resolveMandalaStageModel('scan');
  const resolvedSynthModel = resolveMandalaStageModel('synthesize');
  const vaultReady = vaultSummary.runnableCount > 0;
  const canUndoCount = (historyByTabRef.current[s.mapId] || []).length;
  const canRedoCount = (redoByTabRef.current[s.mapId] || []).length;
  void vaultTick;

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
      {/* Single-Row Responsive Topbar (Never clips right-edge buttons on APK / Pixel Fold) */}
      <header
        className="topbar"
        style={{ gap: 8, padding: '8px 12px' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="brand-cluster" style={{ flexShrink: 1, minWidth: 140 }}>
          <MandalaSealIcon size={26} />
          <span className="brand-title">Mandala</span>
          <div className="inline-title-wrap" style={{ maxWidth: 150 }}>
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

        <div
          className="toolbar-actions"
          style={{
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 5,
            overflow: 'visible',
            maxWidth: '100%',
            flexShrink: 1,
          }}
        >
          {/* File Menu */}
          <div className="dropdown">
            <button
              className="btn"
              onClick={(e) => { e.stopPropagation(); setOpenDropdown((prev) => (prev === 'file' ? null : 'file')); }}
            >
              File ▾
            </button>
            {openDropdown === 'file' && (
              <div className="dropdown-menu" onClick={(e) => e.stopPropagation()}>
                <button className="dropdown-item" onClick={() => { setOpenDropdown(null); if (window.confirm('Start a new map? Current map is archived in Recents.')) startBlankMap(); }}>
                  <span>New Map</span><span>New</span>
                </button>
                <button className="dropdown-item" onClick={() => { setOpenDropdown(null); fileInputRef.current?.click(); }}>
                  <span>Open Local File…</span><span>.mm / .json</span>
                </button>
                <button className="dropdown-item" onClick={saveLocalMM}>
                  <span>{workbookTabs.length > 1 ? `Save Workbook (${workbookTabs.length} Tabs)` : 'Save Local'}</span><span>Ctrl+S</span>
                </button>
                {workbookTabs.length > 1 && (
                  <button className="dropdown-item" onClick={saveSingleTabLocalMM}>
                    <span>Save Active Tab Only</span><span>.mm</span>
                  </button>
                )}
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
          <button
            className="btn"
            title={
              vaultSummary.isUnlocked
                ? `Vault Unlocked: ${vaultSummary.vaultName} (${vaultSummary.runnableCount} models)`
                : 'Configure Key Vault, Kosh Models & Process Allocation'
            }
            onClick={() => setKeyVaultModalOpen(true)}
          >
            {vaultSummary.isUnlocked ? `🔓 Keys & AI (${vaultSummary.runnableCount})` : '🔑 Keys & AI'}
          </button>

          {vaultSummary.isUnlocked && mandalaWalletSummary && (
            <div style={{ position: 'relative' }} onClick={(e) => e.stopPropagation()}>
              <button
                className="btn"
                title="Peek into per-provider credits, balances & CaaS Processing Mode"
                onClick={() => setWalletPopoverOpen((v) => !v)}
              >
                WALLET
                {mandalaWalletSummary.ledgerCount > 0
                  ? ` · $${mandalaWalletSummary.totalSpentUsd.toFixed(4)}`
                  : ''}
                {' ▾'}
              </button>

              {walletPopoverOpen && (
                <div
                  role="dialog"
                  aria-label="Mandala Provider Wallets & Processing Mode"
                  style={{
                    position: 'fixed',
                    top: 56,
                    right: 16,
                    width: 'min(390px, calc(100vw - 24px))',
                    maxHeight: 'calc(100vh - 80px)',
                    overflowY: 'auto',
                    overflowX: 'hidden',
                    boxSizing: 'border-box',
                    background: 'var(--surface-bg, #FAF8F4)',
                    color: 'var(--graphite-ink, #1C1E21)',
                    border: '1px solid var(--stone-border, rgba(92,64,51,0.24))',
                    borderTop: '3px solid var(--brand-coral, #D8522B)',
                    borderRadius: 12,
                    padding: 14,
                    boxShadow: '0 14px 36px rgba(0, 0, 0, 0.24)',
                    zIndex: 1100,
                    display: 'grid',
                    gridTemplateColumns: 'minmax(0, 1fr)',
                    gap: 10,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 8,
                      borderBottom: '1px solid var(--stone-border, rgba(92,64,51,0.18))',
                      paddingBottom: 8,
                    }}
                  >
                    <div>
                      <div style={{ fontFamily: 'var(--font-telemetry)', fontSize: 9.5, color: 'var(--muted-ash)' }}>
                        CREDIT PASSBOOK · CAAS ROUTING
                      </div>
                      <strong style={{ fontFamily: 'var(--font-header)', fontSize: 17 }}>
                        Provider Wallets
                      </strong>
                    </div>
                    <div style={{ display: 'inline-flex', gap: 5 }}>
                      {yantraVault.hasProviderKey('openrouter') && (
                        <button
                          type="button"
                          className="btn"
                          disabled={isRefreshingWallet}
                          onClick={() => {
                            setIsRefreshingWallet(true);
                            void refreshMandalaOpenRouterWallet()
                              .then(() => setVaultTick((t) => t + 1))
                              .catch(() => {})
                              .finally(() => setIsRefreshingWallet(false));
                          }}
                          title="Refresh live OpenRouter balance"
                        >
                          {isRefreshingWallet ? '…' : '↻'}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn"
                        onClick={() => {
                          setWalletPopoverOpen(false);
                          setKeyVaultModalOpen(true);
                        }}
                      >
                        Manage →
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => setWalletPopoverOpen(false)}
                      >
                        ✕
                      </button>
                    </div>
                  </div>

                  {/* Processing Mode (Economy / Fast / Studio) */}
                  <div style={{ display: 'grid', gap: 5 }}>
                    <div style={{ fontFamily: 'var(--font-telemetry)', fontSize: 9.5, color: 'var(--muted-ash)' }}>
                      AI PROCESSING MODE
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 5 }}>
                      {(
                        [
                          { id: 'cheapest', label: 'Economy' },
                          { id: 'fastest', label: 'Fast' },
                          { id: 'best_quality', label: 'Studio' },
                        ] as Array<{ id: RoutingGoal; label: string }>
                      ).map((g) => (
                        <button
                          key={g.id}
                          type="button"
                          className={processingGoal === g.id ? 'btn btn-primary' : 'btn'}
                          onClick={() => handleChangeGoal(g.id)}
                          style={{ justifyContent: 'center' }}
                        >
                          {g.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Per-Provider Wallets */}
                  {mandalaKeyedProviderIds.length === 0 ? (
                    <div style={{ fontSize: 13, color: 'var(--muted-ash)', fontFamily: 'var(--font-ui)' }}>
                      No API keys saved yet. Open Keys &amp; AI to add keys.
                    </div>
                  ) : (
                    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 7 }}>
                      {mandalaKeyedProviderIds.map((labId) => {
                        const w = yantraVault.getProviderWallet(labId);
                        const parts = formatMandalaWalletPeek(w);
                        const badgeBg = w?.exhausted
                          ? '#9E2A1C'
                          : w?.mode === 'live_api'
                          ? '#1D6B42'
                          : w?.mode === 'self_tracked'
                          ? '#5C4033'
                          : '#6D6860';
                        return (
                          <div
                            key={labId}
                            style={{
                              padding: '8px 10px',
                              borderRadius: 8,
                              background: 'var(--canvas-bg, #EFECE4)',
                              border: '1px solid var(--stone-border, rgba(92,64,51,0.2))',
                              display: 'grid',
                              gridTemplateColumns: 'minmax(0, 1fr)',
                              gap: 3,
                            }}
                          >
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                              <strong style={{ fontFamily: 'var(--font-header)', fontSize: 15 }}>
                                {formatMandalaProviderTitle(labId, w)}
                              </strong>
                              <span
                                style={{
                                  fontFamily: 'var(--font-telemetry)',
                                  fontSize: 9,
                                  fontWeight: 700,
                                  padding: '2px 6px',
                                  borderRadius: 4,
                                  background: badgeBg,
                                  color: '#FFFFFF',
                                }}
                              >
                                {w?.exhausted
                                  ? '402'
                                  : w?.mode === 'live_api'
                                  ? 'LIVE'
                                  : w?.currency === 'CREDITS'
                                  ? 'CREDITS'
                                  : w?.currency === 'MINUTES'
                                  ? 'MINUTES'
                                  : w?.mode === 'self_tracked'
                                  ? 'TRACKED'
                                  : 'SPEND'}
                              </span>
                            </div>
                            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                              <span style={{ fontFamily: 'var(--font-telemetry)', fontSize: 11.5, fontWeight: 700 }}>
                                {parts.primary}
                              </span>
                              <span style={{ fontFamily: 'var(--font-telemetry)', fontSize: 10, color: 'var(--muted-ash)' }}>
                                {parts.secondary}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {mandalaRecentLedger.length > 0 && (
                    <div
                      style={{
                        borderTop: '1px solid var(--stone-border, rgba(92,64,51,0.18))',
                        paddingTop: 8,
                        display: 'grid',
                        gap: 5,
                      }}
                    >
                      <div style={{ fontFamily: 'var(--font-telemetry)', fontSize: 9.5, fontWeight: 700, color: 'var(--muted-ash)' }}>
                        RECENT RUNS ({mandalaWalletSummary.ledgerCount} TOTAL)
                      </div>
                      {mandalaRecentLedger.map((row) => (
                        <div
                          key={row.id}
                          style={{
                            display: 'grid',
                            gridTemplateColumns: 'minmax(0, 1fr) auto',
                            alignItems: 'center',
                            gap: 10,
                            padding: '4px 6px',
                            borderRadius: 5,
                            background: 'var(--canvas-bg, #EFECE4)',
                            fontFamily: 'var(--font-telemetry)',
                            fontSize: 10,
                          }}
                        >
                          <span
                            title={`${row.appId} · ${row.capability} · ${row.modelId}`}
                            style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                          >
                            <strong>{row.capability}</strong> · {row.modelId}
                          </span>
                          <strong style={{ whiteSpace: 'nowrap' }}>${row.actualCostUsd.toFixed(5)}</strong>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Insert Menu */}
          <div className="dropdown">
            <button
              className="btn"
              onClick={(e) => { e.stopPropagation(); setOpenDropdown((prev) => (prev === 'insert' ? null : 'insert')); }}
            >
              + Insert ▾
            </button>
            {openDropdown === 'insert' && (
              <div className="dropdown-menu" onClick={(e) => e.stopPropagation()}>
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
              onClick={(e) => { e.stopPropagation(); setOpenDropdown((prev) => (prev === 'layout' ? null : 'layout')); }}
            >
              Layout ▾
            </button>
            {openDropdown === 'layout' && (
              <div className="dropdown-menu" onClick={(e) => e.stopPropagation()}>
                <button className="dropdown-item" onClick={() => selectLayoutMode('manual')}><span>Manual Freeform</span><span>Free</span></button>
                <button className="dropdown-item" onClick={() => selectLayoutMode('radial')}><span>Auto: Radial</span><span>Balanced</span></button>
                <button className="dropdown-item" onClick={() => selectLayoutMode('right-tree')}><span>Auto: Right Tree</span><span>Tree</span></button>
                <button className="dropdown-item" onClick={() => selectLayoutMode('top-down')}><span>Auto: Top-Down</span><span>Org</span></button>
                <div className="dropdown-divider" />
                <button className="dropdown-item" onClick={runTidyNow}><span>Tidy &amp; Fit to Screen</span><span>Fit</span></button>
              </div>
            )}
          </div>

          {/* Fold / Unfold Depth Menu */}
          <div className="dropdown">
            <button
              className="btn"
              title="Fold or unfold map branches by hierarchy depth"
              onClick={(e) => { e.stopPropagation(); setOpenDropdown((prev) => (prev === 'fold' ? null : 'fold')); }}
            >
              Fold ▾
            </button>
            {openDropdown === 'fold' && (
              <div className="dropdown-menu" onClick={(e) => e.stopPropagation()}>
                <button className="dropdown-item" onClick={() => foldMapToDepth(1)}><span>Level 1 Only (Executive)</span><span>L1</span></button>
                <button className="dropdown-item" onClick={() => foldMapToDepth(2)}><span>Fold to 2 Levels</span><span>L1–L2</span></button>
                <button className="dropdown-item" onClick={() => foldMapToDepth(3)}><span>Unfold to 3 Levels</span><span>L1–L3</span></button>
                <button className="dropdown-item" onClick={() => foldMapToDepth(99)}><span>Unfold All Levels</span><span>All</span></button>
                <div className="dropdown-divider" />
                <button className="dropdown-item" onClick={() => { setOpenDropdown(null); toggleFoldSelected(); }}><span>Toggle Selected Branch</span><span>Node</span></button>
              </div>
            )}
          </div>

          <div className="divider-v" />

          <button
            className="btn"
            disabled={canUndoCount === 0}
            style={{ opacity: canUndoCount === 0 ? 0.45 : 1, padding: '5px 8px', whiteSpace: 'nowrap' }}
            onClick={undo}
            title={canUndoCount > 0 ? `Undo [Ctrl+Z] (${canUndoCount} step${canUndoCount === 1 ? '' : 's'})` : 'Nothing to Undo'}
          >
            ↶ Undo
          </button>
          <button
            className="btn"
            disabled={canRedoCount === 0}
            style={{ opacity: canRedoCount === 0 ? 0.45 : 1, padding: '5px 8px', whiteSpace: 'nowrap' }}
            onClick={redo}
            title={canRedoCount > 0 ? `Redo [Ctrl+Y] (${canRedoCount} step${canRedoCount === 1 ? '' : 's'})` : 'Nothing to Redo'}
          >
            ↷ Redo
          </button>

          {/* Style Popover (7 Palettes) */}
          <div className="dropdown">
            <button
              className="btn"
              onClick={(e) => { e.stopPropagation(); setOpenDropdown((prev) => (prev === 'style' ? null : 'style')); }}
            >
              Style ▾
            </button>
            {openDropdown === 'style' && (
              <div className="dropdown-menu dropdown-menu-right style-popover" onClick={(e) => e.stopPropagation()}>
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

                <div className="popover-section" onClick={(e) => e.stopPropagation()}>
                  <span className="popover-label">Node &amp; Branch Color</span>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8, marginTop: 4 }}>
                    {CURATED_NODE_COLORS.map((c) => {
                      const active = (selectedStylable?.accent || '').toLowerCase() === c.hex.toLowerCase();
                      return (
                        <button
                          key={c.hex}
                          type="button"
                          title={c.name}
                          aria-label={c.name}
                          onClick={() => applyColorToSelected(c.hex)}
                          style={{
                            width: 30,
                            height: 30,
                            borderRadius: 8,
                            background: c.hex,
                            border: active ? '2.5px solid #1C1E21' : '1px solid rgba(0,0,0,0.18)',
                            color: '#FFFFFF',
                            fontWeight: 700,
                            fontSize: 13,
                            cursor: 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                          }}
                        >
                          {active ? '✓' : ''}
                        </button>
                      );
                    })}
                  </div>
                  <label
                    style={{
                      marginTop: 8,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '4px 8px',
                      borderRadius: 6,
                      border: '1px solid var(--stone-border, #D5CBB8)',
                      background: '#FFFFFF',
                      fontSize: 11.5,
                      cursor: 'pointer',
                    }}
                  >
                    <span>Custom Color ({(selectedStylable?.accent || '#C84B31').toUpperCase()})</span>
                    <input
                      type="color"
                      value={selectedStylable?.accent || '#C84B31'}
                      onChange={(e) => applyColorToSelected(e.target.value)}
                      style={{ width: 26, height: 22, border: 'none', padding: 0, background: 'transparent', cursor: 'pointer' }}
                    />
                  </label>
                  {selectedNode && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
                      <div className="format-group">
                        <button
                          type="button"
                          className={`fmt-btn ${selectedNode.fillMode !== 'solid' ? 'active' : ''}`}
                          onClick={() => setFillModeForSelected('outline')}
                        >
                          ▢ Outline
                        </button>
                        <button
                          type="button"
                          className={`fmt-btn ${selectedNode.fillMode === 'solid' ? 'active' : ''}`}
                          onClick={() => setFillModeForSelected('solid')}
                        >
                          ■ Solid Fill
                        </button>
                      </div>
                      <label style={{ fontSize: 11.5, display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={cascadeColorToChildren}
                          onChange={(e) => setCascadeColorToChildren(e.target.checked)}
                        />
                        Apply color &amp; fill to children
                      </label>
                      <button
                        type="button"
                        className="btn"
                        style={{ width: '100%', fontSize: 11.5, padding: '4px 8px' }}
                        onClick={harmonizeBranchStyle}
                      >
                        🎨 Unify All Children to This Format
                      </button>
                    </div>
                  )}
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
              onClick={(e) => { e.stopPropagation(); setOpenDropdown((prev) => (prev === 'export' ? null : 'export')); }}
            >
              Export ▾
            </button>
            {openDropdown === 'export' && (
              <div className="dropdown-menu dropdown-menu-right" onClick={(e) => e.stopPropagation()}>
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
                <button className="dropdown-item" onClick={saveLocalMM}><span>{workbookTabs.length > 1 ? `Workbook Mindmap (${workbookTabs.length} Tabs)` : 'Standard Mindmap (Native)'}</span><span>.mm</span></button>
                {workbookTabs.length > 1 && (
                  <button className="dropdown-item" onClick={saveSingleTabLocalMM}><span>Active Tab Only</span><span>.mm</span></button>
                )}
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
              setWalletPopoverOpen(false);
              yantraVault.lockVault();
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
              <button className="ctx-btn" title="Choose node/branch color, fill mode & unify children" onClick={() => { s.contextBarHidden = true; setColorPopoverOpen(true); bumpUi(); }}>🎨 Color</button>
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

      {/* Dedicated Touch-Friendly Color & Fill Picker (Opened from Node Context Bar) */}
      {colorPopoverOpen && selectedNode && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            position: 'fixed',
            right: 20,
            top: 76,
            width: 280,
            maxWidth: 'calc(100vw - 24px)',
            background: 'var(--surface-bg, #FAF8F4)',
            border: '1px solid var(--stone-border, #D5CBB8)',
            borderTop: `4px solid ${selectedNode.accent || '#C84B31'}`,
            borderRadius: 10,
            boxShadow: '0 14px 36px rgba(0,0,0,0.22)',
            padding: 12,
            zIndex: 3200,
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <strong style={{ fontSize: 13.5, color: '#1C1E21' }}>
              🎨 Color &amp; Fill
            </strong>
            <button
              type="button"
              aria-label="Close color picker"
              onClick={() => setColorPopoverOpen(false)}
              style={{
                background: '#EFECE4',
                color: '#1C1E21',
                border: '1px solid #C6BCA8',
                borderRadius: 6,
                width: 26,
                height: 26,
                fontSize: 13,
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              ✕
            </button>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8 }}>
            {CURATED_NODE_COLORS.map((c) => {
              const active = (selectedNode.accent || '').toLowerCase() === c.hex.toLowerCase();
              return (
                <button
                  key={c.hex}
                  type="button"
                  title={c.name}
                  onClick={() => applyColorToSelected(c.hex)}
                  style={{
                    height: 34,
                    borderRadius: 8,
                    background: c.hex,
                    border: active ? '2.5px solid #1C1E21' : '1px solid rgba(0,0,0,0.2)',
                    color: '#FFFFFF',
                    fontWeight: 700,
                    fontSize: 14,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  {active ? '✓' : ''}
                </button>
              );
            })}
          </div>

          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              padding: '6px 10px',
              borderRadius: 6,
              border: '1px solid var(--stone-border, #D5CBB8)',
              background: '#FFFFFF',
              fontSize: 12,
              cursor: 'pointer',
            }}
          >
            <span>Custom Color ({(selectedNode.accent || '#C84B31').toUpperCase()})</span>
            <input
              type="color"
              value={selectedNode.accent || '#C84B31'}
              onChange={(e) => applyColorToSelected(e.target.value)}
              style={{ width: 28, height: 24, border: 'none', padding: 0, background: 'transparent', cursor: 'pointer' }}
            />
          </label>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
            <button
              type="button"
              className={`btn ${selectedNode.fillMode !== 'solid' ? 'btn-ink' : ''}`}
              style={{ fontSize: 12, padding: '6px 8px' }}
              onClick={() => setFillModeForSelected('outline')}
            >
              ▢ Outline
            </button>
            <button
              type="button"
              className={`btn ${selectedNode.fillMode === 'solid' ? 'btn-ink' : ''}`}
              style={{ fontSize: 12, padding: '6px 8px' }}
              onClick={() => setFillModeForSelected('solid')}
            >
              ■ Solid Fill
            </button>
          </div>

          <label style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={cascadeColorToChildren}
              onChange={(e) => setCascadeColorToChildren(e.target.checked)}
            />
            Apply color &amp; fill to all children
          </label>

          <button
            type="button"
            className="btn"
            style={{ width: '100%', fontSize: 12, padding: '6px 8px' }}
            onClick={() => {
              harmonizeBranchStyle();
              setColorPopoverOpen(false);
            }}
          >
            ✨ Unify All Children to This Format
          </button>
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

      {/* On-Demand Draggable Descriptive Text Box (Auto-dismisses on modals/Escape/canvas click) */}
      {detailPopoverNodeId && (() => {
        const targetNode = s.nodes.find((n) => n.id === detailPopoverNodeId);
        if (!targetNode) return null;
        return (
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              position: 'fixed',
              left: detailPopoverPos.x,
              top: detailPopoverPos.y,
              width: 350,
              maxWidth: 'calc(100vw - 24px)',
              background: 'var(--surface-bg, #FAF8F4)',
              border: '1px solid var(--stone-border, #D5CBB8)',
              borderTop: `4px solid ${targetNode.accent || '#C84B31'}`,
              borderRadius: 10,
              boxShadow: '0 14px 36px rgba(0,0,0,0.22)',
              padding: 12,
              zIndex: 3100,
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div
              onPointerDown={(e) => {
                if ((e.target as HTMLElement).closest('button')) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                detailDragRef.current = {
                  startX: e.clientX,
                  startY: e.clientY,
                  origX: detailPopoverPos.x,
                  origY: detailPopoverPos.y,
                };
              }}
              onPointerMove={(e) => {
                if (!detailDragRef.current) return;
                const nextX = Math.min(
                  Math.max(12, detailDragRef.current.origX + (e.clientX - detailDragRef.current.startX)),
                  window.innerWidth - 180
                );
                const nextY = Math.min(
                  Math.max(58, detailDragRef.current.origY + (e.clientY - detailDragRef.current.startY)),
                  window.innerHeight - 100
                );
                setDetailPopoverPos({ x: nextX, y: nextY });
              }}
              onPointerUp={(e) => {
                detailDragRef.current = null;
                try {
                  e.currentTarget.releasePointerCapture(e.pointerId);
                } catch {
                  // ignore
                }
              }}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
                cursor: 'grab',
                userSelect: 'none',
                borderBottom: '1px solid var(--stone-border, #D5CBB8)',
                paddingBottom: 6,
              }}
              title="Drag header to move"
            >
              <strong style={{ fontSize: 14.5, color: '#1C1E21', wordBreak: 'break-word', flex: 1 }}>
                ⠿ {targetNode.text.replace(/\n/g, ' ')}
              </strong>
              <button
                type="button"
                aria-label="Close details"
                onClick={() => setDetailPopoverNodeId(null)}
                style={{
                  background: '#EFECE4',
                  color: '#1C1E21',
                  border: '1px solid #C6BCA8',
                  borderRadius: 6,
                  width: 28,
                  height: 28,
                  fontSize: 14,
                  fontWeight: 700,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                ✕
              </button>
            </div>
            <textarea
              rows={7}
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
                padding: 10,
                borderRadius: 6,
                border: '1px solid var(--stone-border, #D5CBB8)',
                background: '#FFFFFF',
                color: '#1C1E21',
                fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
                fontSize: 13.5,
                lineHeight: 1.55,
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

      {/* Document-to-Mindmap Modal (Persistent Named Document & Multi-Pass Library + Sticky Footer) */}
      {docModalOpen && (
        <div
          className="modal-backdrop"
          style={{
            zIndex: 4000,
            display: keyVaultModalOpen ? 'none' : 'flex',
          }}
          onClick={() => !docBusy && closeDocModal()}
        >
          <div
            className="modal-card"
            style={{
              maxHeight: '88vh',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              padding: 0,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Fixed Modal Header */}
            <div className="modal-header" style={{ padding: '14px 18px', borderBottom: '1px solid var(--stone-border, #D5CBB8)', flexShrink: 0 }}>
              <span className="modal-title">AI Document Import &amp; Multi-Pass Library</span>
              <button className="btn" onClick={closeDocModal}>✕</button>
            </div>

            {/* Scrollable Body */}
            <div style={{ flex: 1, overflowY: 'auto', minHeight: 0, padding: '14px 18px', display: 'flex', flexDirection: 'column', gap: 10 }}>
              {!isOnline && (
                <div className="folder-bar" style={{ borderColor: 'var(--brand-coral)', color: 'var(--brand-coral)' }}>
                  <strong style={{ fontSize: 13 }}>
                    Internet connection required for the AI model to analyze documents.
                  </strong>
                </div>
              )}

              {/* Read-Only App-Level Vault & Process Model Summary */}
              <div className="folder-bar" style={{ flexWrap: 'wrap', gap: 8 }}>
                <div style={{ flex: 1, minWidth: 220 }}>
                  <strong style={{ fontSize: 12.5, display: 'block' }}>
                    {vaultSummary.isUnlocked
                      ? `🔓 Vault Unlocked · ${vaultSummary.vaultName}`
                      : vaultSummary.status === 'locked'
                        ? `🔒 Vault Locked · ${vaultSummary.vaultName}`
                        : '🔒 No Key Vault Unlocked'}
                  </strong>
                  <span className="file-meta" style={{ display: 'block', marginTop: 2 }}>
                    {vaultReady
                      ? `Scan: ${resolvedScanModel?.model.label || resolvedScanModel?.model.id || 'Unassigned'} · Build: ${resolvedSynthModel?.model.label || resolvedSynthModel?.model.id || 'Unassigned'}`
                      : 'Configure your Key Vault, Kosh Models & Process Allocation in Keys & AI.'}
                  </span>
                </div>
                <button className="btn" onClick={() => setKeyVaultModalOpen(true)}>
                  ⚙ Keys &amp; AI
                </button>
              </div>

              {/* Persistent Named Document & Multi-Pass Library (IndexedDB + Cloud Sync) */}
              <div
                className="folder-bar"
                style={{
                  flexDirection: 'column',
                  alignItems: 'stretch',
                  gap: 8,
                  background: activeLibraryDoc ? 'rgba(74, 107, 93, 0.08)' : undefined,
                  borderColor: activeLibraryDoc ? '#4A6B5D' : undefined,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                  <span className="file-meta" style={{ fontWeight: 700 }}>
                    📚 Saved Document Library ({libraryDocs.length} doc{libraryDocs.length === 1 ? '' : 's'} stored locally · Cross-Device Cloud Sync)
                  </span>
                  <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                    <button
                      className="btn"
                      style={{ fontSize: 11, padding: '3px 8px' }}
                      disabled={Boolean(docBusy) || !isOnline}
                      title="List & pull synced documents from Google Drive / OneDrive (Mandala-Scans)"
                      onClick={() => void handleOpenCloudLibraryPicker()}
                    >
                      ☁ Pull Cloud
                    </button>
                    <button
                      className="btn"
                      style={{ fontSize: 11, padding: '3px 8px' }}
                      disabled={Boolean(docBusy)}
                      title="Import a saved .mandala-doc.json bundle"
                      onClick={() => scanCacheFileInputRef.current?.click()}
                    >
                      📂 Open File
                    </button>
                  </div>
                </div>

                {/* Saved Document Selector + Document Admin Actions */}
                <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                  <select
                    className="palette-select"
                    style={{ flex: 1, minWidth: 210 }}
                    value={selectedLibraryDocId}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (!val) {
                        setSelectedLibraryDocId('');
                        setSelectedPassId('');
                        setDocFileName('');
                        setDocSourceText('');
                        setDocMatches([]);
                        setDocStep('input');
                        setDocFileStatus('Supports .md, .txt, .docx, and 200+ page .pdf (Full Document)');
                        return;
                      }
                      const found = libraryDocs.find((d) => d.id === val);
                      if (found) handleSelectLibraryDoc(found);
                    }}
                  >
                    <option value="">-- New Document (Upload Below) --</option>
                    {libraryDocs.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.docName} ({d.passes.length} pass{d.passes.length === 1 ? '' : 'es'}{d.extractedText ? ` · ${Math.round(d.extractedText.length / 1000)}k chars` : ''})
                      </option>
                    ))}
                  </select>

                  {activeLibraryDoc && (
                    <>
                      <button
                        className="btn"
                        style={{ fontSize: 11, padding: '4px 8px' }}
                        disabled={Boolean(docBusy)}
                        title="Rename saved document"
                        onClick={() => void handleRenameLibraryDoc(activeLibraryDoc)}
                      >
                        ✎ Rename
                      </button>
                      <button
                        className="btn"
                        style={{ fontSize: 11, padding: '4px 8px' }}
                        disabled={Boolean(docBusy) || !isOnline}
                        title="Sync extracted document + all passes to Google Drive / OneDrive"
                        onClick={() => void handleSyncDocToCloud(activeLibraryDoc)}
                      >
                        ☁ Sync
                      </button>
                      <button
                        className="btn"
                        style={{ fontSize: 11, padding: '4px 8px' }}
                        disabled={Boolean(docBusy)}
                        title="Download .mandala-doc.json backup"
                        onClick={() => handleExportLibraryDocFile(activeLibraryDoc)}
                      >
                        💾 Save
                      </button>
                      <button
                        className="btn"
                        style={{ fontSize: 11, padding: '4px 8px', color: '#8E2D1E' }}
                        disabled={Boolean(docBusy)}
                        title="Delete document & passes from local library"
                        onClick={() => void handleDeleteLibraryDoc(activeLibraryDoc)}
                      >
                        🗑
                      </button>
                    </>
                  )}
                </div>

                {/* Cloud Library Picker Drawer */}
                {cloudLibraryOpen && (
                  <div style={{ background: '#FFFFFF', border: '1px solid var(--stone-border, #D5CBB8)', borderRadius: 6, padding: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <strong style={{ fontSize: 12 }}>☁ Synced Documents in Cloud (Mandala-Scans)</strong>
                      <button className="btn" style={{ padding: '1px 6px', fontSize: 11 }} onClick={() => setCloudLibraryOpen(false)}>✕</button>
                    </div>
                    {cloudLibraryList.length === 0 ? (
                      <span className="file-meta">No documents synced to Cloud yet.</span>
                    ) : (
                      cloudLibraryList.map((entry) => (
                        <div key={entry.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, fontSize: 12, borderTop: '1px solid #EFECE4', paddingTop: 4 }}>
                          <div>
                            <strong>{entry.docName}</strong>
                            <span className="file-meta" style={{ display: 'block' }}>{entry.passCount} pass(es) • {entry.updatedAt}</span>
                          </div>
                          <button
                            className="btn btn-ink"
                            style={{ fontSize: 11, padding: '3px 8px' }}
                            disabled={Boolean(docBusy)}
                            onClick={() => void handlePullCloudLibraryDoc(entry)}
                          >
                            Load
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                )}

                {/* Saved Topic Passes for Active Document (Recall Past Pass or Start New Topic Pass on Stored Pages) */}
                {activeLibraryDoc && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, borderTop: '1px solid rgba(0,0,0,0.08)', paddingTop: 6 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                      <span className="file-meta">
                        Topic Passes for <strong>{activeLibraryDoc.docName}</strong>:
                      </span>
                      <button
                        className="btn"
                        style={{ fontSize: 11, padding: '3px 8px' }}
                        disabled={Boolean(docBusy)}
                        onClick={() => handleStartNewTopicPassOnDoc(activeLibraryDoc)}
                      >
                        + New Topic Pass (Same Doc)
                      </button>
                    </div>

                    {activeLibraryDoc.passes.length > 0 && (
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                        <select
                          className="palette-select"
                          style={{ flex: 1, minWidth: 200 }}
                          value={selectedPassId}
                          onChange={(e) => {
                            const p = activeLibraryDoc.passes.find((x) => x.id === e.target.value);
                            if (p) handleLoadPassIntoStep2(activeLibraryDoc, p);
                          }}
                        >
                          <option value="">-- Select a Saved Topic Pass --</option>
                          {activeLibraryDoc.passes.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.passName} ({p.matches.length} sections · {p.createdAt})
                            </option>
                          ))}
                        </select>

                        {activeLibraryPass && (
                          <>
                            <button
                              className="btn btn-primary"
                              style={{ fontSize: 11, padding: '4px 9px' }}
                              disabled={Boolean(docBusy)}
                              onClick={() => handleLoadPassIntoStep2(activeLibraryDoc, activeLibraryPass)}
                            >
                              ▶ Recall Pass (0 Scan Tokens)
                            </button>
                            <button
                              className="btn"
                              style={{ fontSize: 11, padding: '4px 8px' }}
                              disabled={Boolean(docBusy)}
                              title="Rename pass"
                              onClick={() => void handleRenameLibraryPass(activeLibraryDoc, activeLibraryPass)}
                            >
                              ✎
                            </button>
                            <button
                              className="btn"
                              style={{ fontSize: 11, padding: '4px 8px', color: '#8E2D1E' }}
                              disabled={Boolean(docBusy)}
                              title="Delete pass"
                              onClick={() => void handleDeleteLibraryPass(activeLibraryDoc, activeLibraryPass)}
                            >
                              🗑
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )}

                <input
                  ref={scanCacheFileInputRef}
                  type="file"
                  accept=".json,application/json,*/*"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) handleImportLibraryDocFile(file);
                    e.target.value = '';
                  }}
                />
              </div>

              {docStep === 'input' && (
                <div className="folder-bar">
                  <div>
                    <span className="file-meta">Upload New .md, .txt, .docx, or 200+ page .pdf</span>
                    <span className="file-meta" style={{ color: 'var(--graphite-ink)' }}>{docFileStatus}</span>
                  </div>
                  <button
                    className="btn btn-ink"
                    disabled={Boolean(docBusy)}
                    onClick={() => docFileInputRef.current?.click()}
                  >
                    Choose File…
                  </button>
                  <input
                    ref={docFileInputRef}
                    type="file"
                    accept=".md,.txt,.docx,.pdf,.html,.htm"
                    style={{ display: 'none' }}
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      setSelectedLibraryDocId('');
                      setSelectedPassId('');
                      setDocFileName(file.name);
                      setDocFileStatus(`Reading ${file.name}…`);
                      setDocAiError(null);
                      try {
                        const res = await readDocumentFileToMarkdown(file, (msg) => setDocFileStatus(msg));
                        setDocSourceText(res.text);
                        setDocFileStatus(res.summary);
                        setDocStep('input');
                        // Immediately persist extracted text into IndexedDB under the document's name
                        const savedDoc = await saveLibraryDocument({
                          id: `doc_${Date.now()}`,
                          docName: file.name,
                          docSummary: res.summary,
                          extractedText: res.text,
                          updatedAt: new Date().toLocaleString(),
                          passes: [],
                        });
                        setLibraryDocs((prev) => [savedDoc, ...prev.filter((d) => d.id !== savedDoc.id)]);
                        setSelectedLibraryDocId(savedDoc.id);
                      } catch (err) {
                        setDocFileStatus(err instanceof Error ? err.message : 'Error reading file');
                      }
                      e.target.value = '';
                    }}
                  />
                </div>
              )}

              {/* Target Mode & Auto-Fold Controls */}
              <div className="folder-bar" style={{ flexWrap: 'wrap', gap: 10 }}>
                <div style={{ display: 'flex', gap: 10, fontSize: 12, flexWrap: 'wrap' }}>
                  <label><input type="radio" checked={docTargetMode === 'tabs'} onChange={() => setDocTargetMode('tabs')} /> Separate Workbook Tabs</label>
                  <label><input type="radio" checked={docTargetMode === 'replace'} onChange={() => setDocTargetMode('replace')} /> Replace Map</label>
                  <label><input type="radio" checked={docTargetMode === 'attach'} onChange={() => setDocTargetMode('attach')} /> Attach to Node</label>
                </div>
                <label style={{ fontSize: 12 }}>
                  <input type="checkbox" checked={docAutoFold} onChange={(e) => setDocAutoFold(e.target.checked)} /> Auto-fold Level 4 branches
                </label>
              </div>

              {/* Explicit Structure Controls: Maps Cap, Max Depth (2/3/4), and Branch Width */}
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                {docStep === 'input' && (
                  <input
                    type="text"
                    className="text-input"
                    style={{ flex: 1, minWidth: 220 }}
                    value={docTopicQuery}
                    onChange={(e) => setDocTopicQuery(e.target.value)}
                    placeholder="Describe topic pass & exclusions (e.g. Commercials & BOQ only, or Legal & SLAs)"
                  />
                )}
                {docTargetMode === 'tabs' && (
                  <select
                    className="palette-select"
                    style={{ maxWidth: 165 }}
                    title="Partition or consolidate sections into distinct maps"
                    value={docMaxBuckets}
                    onChange={(e) => setDocMaxBuckets(Number(e.target.value))}
                  >
                    <option value={1}>1 Consolidated Map</option>
                    <option value={2}>2 Distinct Maps</option>
                    <option value={3}>3 Distinct Maps</option>
                    <option value={4}>4 Distinct Maps</option>
                  </select>
                )}
                <select
                  className="palette-select"
                  style={{ maxWidth: 185 }}
                  title="Maximum hierarchy depth below central root"
                  value={docMaxDepth}
                  onChange={(e) => setDocMaxDepth(Number(e.target.value) as TreeMaxDepth)}
                >
                  <option value={2}>Depth: 2 Levels (Brief)</option>
                  <option value={3}>Depth: 3 Levels (Standard)</option>
                  <option value={4}>Depth: 4 Levels (Deep)</option>
                </select>
                <select
                  className="palette-select"
                  style={{ maxWidth: 185 }}
                  title="Number of primary branches around root"
                  value={docBranchWidth}
                  onChange={(e) => setDocBranchWidth(e.target.value as TreeBranchWidth)}
                >
                  <option value="focused">Width: Focused (3-4)</option>
                  <option value="standard">Width: Standard (4-6)</option>
                  <option value="broad">Width: Broad (6-8)</option>
                </select>
              </div>

              {docAiError && (
                <div style={{ padding: '8px 10px', borderRadius: 6, background: 'rgba(200,75,49,0.1)', border: '1px solid var(--brand-coral)', color: '#8E2D1E', fontSize: 12.5 }}>
                  {docAiError}
                </div>
              )}

              {docBusy && (
                <div
                  style={{
                    padding: '8px 10px',
                    borderRadius: 6,
                    background: 'var(--canvas-bg, #F3EFE6)',
                    border: '1px solid var(--stone-border, #D5CBB8)',
                    fontSize: 12.5,
                    fontWeight: 600,
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8,
                  }}
                >
                  <span>⏳ {docBusy}</span>
                  <button className="btn btn-primary" style={{ padding: '3px 10px', fontSize: 11.5 }} onClick={handleStopImport}>
                    ■ Stop
                  </button>
                </div>
              )}

              {docStep === 'input' ? (
                <textarea
                  className="text-input"
                  rows={4}
                  value={docSourceText}
                  onChange={(e) => setDocSourceText(e.target.value)}
                  placeholder="Paste document text, choose a file above, or pick a saved document from your library..."
                />
              ) : (
                <div className="browser-col">
                  <div className="browser-col-header">
                    Confirmed Sections ({docMatches.filter((m) => m.confirmed).length} / {docMatches.length}) — Adjust Depth, Width, Maps or Build Model &amp; Rebuild Anytime
                  </div>
                  <div className="file-list" style={{ maxHeight: 210 }}>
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
              )}
            </div>

            {/* Pinned Sticky Action Footer (Always Visible & Unobstructed) */}
            <div
              style={{
                padding: '12px 18px',
                borderTop: '1px solid var(--stone-border, #D5CBB8)',
                background: 'var(--surface-bg, #FAF8F4)',
                display: 'flex',
                justifyContent: 'flex-end',
                gap: 8,
                flexShrink: 0,
              }}
            >
              {docStep === 'input' ? (
                <>
                  <button className="btn" onClick={docBusy ? handleStopImport : closeDocModal}>
                    {docBusy ? 'Stop' : 'Cancel'}
                  </button>
                  <button
                    className="btn btn-primary"
                    disabled={!isOnline || Boolean(docBusy)}
                    onClick={() => void handleScanDocument()}
                  >
                    1. AI Scan Document
                  </button>
                </>
              ) : (
                <>
                  <button className="btn" disabled={Boolean(docBusy)} onClick={() => setDocStep('input')}>
                    ← New / Edit Pass
                  </button>
                  <button
                    className="btn btn-primary"
                    disabled={!isOnline || Boolean(docBusy) || docMatches.filter((m) => m.confirmed).length === 0}
                    onClick={() => void handleRunDocImport()}
                  >
                    2. Build {docMaxDepth}-Level Mindmap(s)
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Exact Saar-Style SDK KeyVaultUnlockModal + Kosh ModelRegistryPanel + Process Allocation */}
      <KeyVaultModal
        open={keyVaultModalOpen}
        onVaultStateChange={() => setVaultTick((t) => t + 1)}
        onClose={() => setKeyVaultModalOpen(false)}
      />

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
                    setWalletPopoverOpen(false);
                    yantraVault.lockVault();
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
        accept=".mm,.opml,.json,application/xml,text/xml,application/json,*/*"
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

      {/* Tab Close Safeguard Modal (Archives Closed Tab to Recent Maps) */}
      {pendingCloseTab && (
        <div className="modal-backdrop" onClick={() => setPendingCloseTab(null)}>
          <div className="modal-card" style={{ maxWidth: 460 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <span className="modal-title">Close Workbook Tab?</span>
              <button className="btn" onClick={() => setPendingCloseTab(null)}>✕</button>
            </div>
            <div style={{ fontSize: 13.5, lineHeight: 1.5, color: 'var(--graphite-ink, #1C1E21)' }}>
              Close tab <strong>“{pendingCloseTab.title}”</strong>? A backup copy will automatically be saved to{' '}
              <strong>File → Switch / Recent Maps</strong> so you can recover it later.
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
              <button className="btn" onClick={() => setPendingCloseTab(null)}>
                Cancel
              </button>
              <button
                className="btn btn-ink"
                onClick={() => {
                  const target = pendingCloseTab;
                  setPendingCloseTab(null);
                  saveTabLocalMM(target);
                  closeWorkbookTab(target.id);
                }}
              >
                💾 Save .mm &amp; Close
              </button>
              <button
                className="btn btn-primary"
                onClick={() => {
                  const target = pendingCloseTab;
                  setPendingCloseTab(null);
                  closeWorkbookTab(target.id);
                }}
              >
                Close Tab
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Instant Post-Realignment Undo Pill (Appears after Reparent / Delete / Layout / Fold / Unify) */}
      {undoToast &&
        canUndoCount > 0 &&
        !cloudModalOpen &&
        !docModalOpen &&
        !closeModalOpen &&
        !sketchModal.open &&
        !keyVaultModalOpen &&
        !pendingCloseTab && (
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              position: 'fixed',
              right: 14,
              bottom: 84,
              zIndex: 1300,
              background: 'var(--graphite-ink, #1C1E21)',
              color: '#FFFFFF',
              borderRadius: 999,
              padding: '6px 10px 6px 14px',
              boxShadow: '0 8px 24px rgba(0,0,0,0.24)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 10,
              fontSize: 12.5,
            }}
          >
            <span>{undoToast.label}</span>
            <button
              type="button"
              className="btn btn-primary"
              style={{ padding: '3px 10px', fontSize: 12, borderRadius: 999 }}
              onClick={undo}
            >
              ↶ Undo
            </button>
            <button
              type="button"
              aria-label="Dismiss undo notice"
              onClick={() => setUndoToast(null)}
              style={{
                background: 'transparent',
                border: 'none',
                color: '#D5CBB8',
                fontSize: 13,
                cursor: 'pointer',
                padding: '0 4px',
              }}
            >
              ✕
            </button>
          </div>
        )}

      {/* Unified Non-Overlapping Bottom Dock (Hidden while any modal is open so footer never covers modal buttons) */}
      {!cloudModalOpen && !docModalOpen && !closeModalOpen && !sketchModal.open && !keyVaultModalOpen && !pendingCloseTab && (
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          position: 'fixed',
          left: 0,
          right: 0,
          bottom: 0,
          zIndex: 900,
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
          padding: '0 12px 8px 12px',
          pointerEvents: 'none',
        }}
      >
        {/* Hidden Artifacts Restore Tray (Docked cleanly above Workbook Tabs) */}
        {hiddenTrayOpen &&
          hiddenArtifactIds.length > 0 &&
          !cloudModalOpen &&
          !docModalOpen &&
          !closeModalOpen &&
          !sketchModal.open &&
          !keyVaultModalOpen &&
          !pendingCloseTab && (
            <div
              style={{
                pointerEvents: 'auto',
                alignSelf: 'flex-start',
                width: 280,
                maxWidth: 'calc(100vw - 24px)',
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

        {/* Workbook Tab Strip (Always sits above the footer — zero overlap even when footer wraps) */}
        {!cloudModalOpen &&
          !docModalOpen &&
          !closeModalOpen &&
          !sketchModal.open &&
          !keyVaultModalOpen &&
          !pendingCloseTab && (
            <div
              style={{
                pointerEvents: 'auto',
                alignSelf: 'flex-start',
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                maxWidth: '100%',
                overflowX: 'auto',
                padding: '4px 6px',
                background: 'var(--surface-bg, #FAF8F4)',
                border: '1px solid var(--stone-border, #D5CBB8)',
                borderRadius: 8,
                boxShadow: '0 4px 14px rgba(0,0,0,0.08)',
              }}
            >
              {workbookTabs.map((tab) => {
                const isActive = tab.id === activeTabId;
                return (
                  <div
                    key={tab.id}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}
                  >
                    <button
                      className={`btn ${isActive ? 'btn-ink' : ''}`}
                      style={{
                        padding: '4px 12px',
                        fontSize: 12,
                        whiteSpace: 'nowrap',
                      }}
                      onClick={() => {
                        if (!isActive) switchWorkbookTab(tab);
                      }}
                    >
                      {tab.title}
                    </button>
                    {isActive && (
                      <button
                        className="btn"
                        style={{
                          padding: '4px 7px',
                          fontSize: 11,
                          color: '#8E2D1E',
                        }}
                        title={`Close active tab "${tab.title}"`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setPendingCloseTab(tab);
                        }}
                      >
                        ×
                      </button>
                    )}
                  </div>
                );
              })}
              <button
                className="btn"
                style={{ padding: '3px 8px', fontSize: 12, whiteSpace: 'nowrap' }}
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
          )}

        {/* Bottom Status & Zoom Bar (Static inside unified flex dock — cannot overlap tabs) */}
        <footer
          className="bottom-bar"
          style={{
            position: 'static',
            left: 'auto',
            right: 'auto',
            bottom: 'auto',
            width: '100%',
            boxSizing: 'border-box',
            pointerEvents: 'auto',
            padding: 0,
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 6,
          }}
        >
          <div className="control-pill" style={{ flexWrap: 'wrap', rowGap: 2 }}>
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
          <div className="control-pill" style={{ flexShrink: 0 }}>
            <button className="btn" style={{ padding: '3px 8px' }} onClick={() => { s.scale = Math.min(3, s.scale * 1.15); scheduleRender(); bumpUi(); }}>+</button>
            <span>{Math.round(s.scale * 100)}%</span>
            <button className="btn" style={{ padding: '3px 8px' }} onClick={() => { s.scale = Math.max(0.25, s.scale * 0.85); scheduleRender(); bumpUi(); }}>−</button>
            <button className="btn" style={{ padding: '3px 8px' }} onClick={fitMapToViewport}>Fit Map</button>
          </div>
        </footer>
      </div>
      )}
    </>
  );
}
