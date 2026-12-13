import type {
  YantraSketchCard,
  YantraStickyNote,
  SketchStroke,
} from '@project-yantra/yantra-sdk';

export type { YantraSketchCard, YantraStickyNote, SketchStroke };

export type LayoutMode = 'manual' | 'radial' | 'right-tree' | 'top-down';

export type PaletteKey =
  | 'sutra'
  | 'warm'
  | 'botanical'
  | 'brand'
  | 'cobalt'
  | 'midnight'
  | 'monochrome';

export type TextAlign = 'left' | 'center' | 'right' | 'justify';
export type VerticalAlign = 'top' | 'middle' | 'bottom';
export type SelectedItemType = 'node' | 'sticky' | 'sketch';

export interface ItemBounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface MindmapNode {
  id: string;
  parentId: string | null;
  text: string;
  x: number;
  y: number;
  accent: string;
  fillMode: 'solid' | 'outline';
  fontSize: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  textAlign: TextAlign;
  verticalAlign: VerticalAlign;
  wrap: boolean;
  maxWidth: number;
  notes: string;
  collapsed: boolean;
  _bounds?: ItemBounds;
}

export interface PaletteDef {
  name: string;
  label: string;
  canvasBg: string;
  surfaceBg: string;
  nodeFill: string;
  rootFill: string;
  ink: string;
  ash: string;
  border: string;
  navy: string;
  coral: string;
  cobalt: string;
  teal: string;
  amber: string;
  fontHeader: string;
  fontBody: string;
  nodeFont: string;
  swatches: string[];
  isDark?: boolean;
}

export interface MindmapState {
  mapId: string;
  mapTitle: string;
  mapSubtitle: string;
  layoutMode: LayoutMode;
  palette: PaletteKey;
  nodes: MindmapNode[];
  stickies: YantraStickyNote[];
  sketches: YantraSketchCard[];
  selectedId: string;
  selectedType: SelectedItemType;
  reparentSourceId: string | null;
  contextBarHidden: boolean;
  panX: number;
  panY: number;
  scale: number;
  cloudFileId: string | null;
  cloudFileName: string | null;
  cloudProvider: 'google-drive' | 'onedrive' | null;
}

export interface RecentMapEntry {
  id: string;
  title: string;
  nodeCount: number;
  updatedAt: string;
  mm: string;
}
