import type { PaletteDef, PaletteKey } from './types';

export const PALETTES: Record<PaletteKey, PaletteDef> = {
  sutra: {
    name: 'SUTRA CANVAS',
    label: 'Sutra Canvas (Indic Parchment)',
    canvasBg: '#F3EFE6',
    surfaceBg: '#FAF8F4',
    nodeFill: '#FAF8F4',
    rootFill: '#4A6B5D',
    ink: '#1C1E21',
    ash: '#5C4033',
    border: '#D5CBB8',
    navy: '#1C1E21',
    coral: '#C84B31',
    cobalt: '#4A6B5D',
    teal: '#4A6B5D',
    amber: '#D49B35',
    fontHeader: "'EB Garamond', Georgia, serif",
    fontBody: "'EB Garamond', Georgia, serif",
    nodeFont: '"EB Garamond", Georgia, serif',
    swatches: ['#4A6B5D', '#C84B31', '#D49B35', '#5C4033', '#1C1E21'],
  },
  warm: {
    name: 'WARM PAPER',
    label: 'Warm Paper',
    canvasBg: '#F7F5F0',
    surfaceBg: '#EFECE6',
    nodeFill: '#EFECE6',
    rootFill: '#1C1B18',
    ink: '#1C1B18',
    ash: '#6E6A63',
    border: '#DCD7CD',
    navy: '#1C1B18',
    coral: '#C84B31',
    cobalt: '#3B4E6B',
    teal: '#4A6B5D',
    amber: '#D9822B',
    fontHeader: "'EB Garamond', Georgia, serif",
    fontBody: "'EB Garamond', Georgia, serif",
    nodeFont: '"EB Garamond", Georgia, serif',
    swatches: ['#C84B31', '#D9822B', '#C59B27', '#4A6B5D', '#3B4E6B'],
  },
  botanical: {
    name: 'BOTANICAL SAGE',
    label: 'Botanical Sage',
    canvasBg: '#F4F7F4',
    surfaceBg: '#E7EFE8',
    nodeFill: '#FFFFFF',
    rootFill: '#1E3A2F',
    ink: '#1E3A2F',
    ash: '#526B5E',
    border: '#C9D8CC',
    navy: '#1E3A2F',
    coral: '#C2593F',
    cobalt: '#2B5B6C',
    teal: '#3B7A57',
    amber: '#D97706',
    fontHeader: "'EB Garamond', Georgia, serif",
    fontBody: "'EB Garamond', Georgia, serif",
    nodeFont: '"EB Garamond", Georgia, serif',
    swatches: ['#1E3A2F', '#3B7A57', '#D97706', '#C2593F', '#2B5B6C'],
  },
  brand: {
    name: 'CORPORATE',
    label: 'Corporate (Navy & Coral)',
    canvasBg: '#FFFFFF',
    surfaceBg: '#F7F8FA',
    nodeFill: '#F7F8FA',
    rootFill: '#002870',
    ink: '#002870',
    ash: '#5A657D',
    border: '#DCE1EB',
    navy: '#002870',
    coral: '#FF5539',
    cobalt: '#1C38F5',
    teal: '#00B290',
    amber: '#FFB600',
    fontHeader: "'Roboto', sans-serif",
    fontBody: "'Roboto', sans-serif",
    nodeFont: '"Roboto", sans-serif',
    swatches: ['#002870', '#FF5539', '#1C38F5', '#00B290', '#FFB600'],
  },
  cobalt: {
    name: 'SLATE & COBALT',
    label: 'Slate & Cobalt',
    canvasBg: '#F8FAFC',
    surfaceBg: '#EFF4FA',
    nodeFill: '#FFFFFF',
    rootFill: '#0F172A',
    ink: '#0F172A',
    ash: '#475569',
    border: '#CBD5E1',
    navy: '#0F172A',
    coral: '#2563EB',
    cobalt: '#4F46E5',
    teal: '#0D9488',
    amber: '#EA580C',
    fontHeader: "'Roboto', sans-serif",
    fontBody: "'Roboto', sans-serif",
    nodeFont: '"Roboto", sans-serif',
    swatches: ['#0F172A', '#2563EB', '#4F46E5', '#0D9488', '#EA580C'],
  },
  midnight: {
    name: 'MIDNIGHT DARK',
    label: 'Midnight Dark',
    canvasBg: '#0B1120',
    surfaceBg: '#162033',
    nodeFill: '#1E293B',
    rootFill: '#38BDF8',
    ink: '#F1F5F9',
    ash: '#94A3B8',
    border: '#334155',
    navy: '#1E293B',
    coral: '#F97316',
    cobalt: '#38BDF8',
    teal: '#34D399',
    amber: '#FBBF24',
    fontHeader: "'Roboto', sans-serif",
    fontBody: "'Roboto', sans-serif",
    nodeFont: '"Roboto", sans-serif',
    swatches: ['#38BDF8', '#F97316', '#A855F7', '#34D399', '#FBBF24'],
    isDark: true,
  },
  monochrome: {
    name: 'MONOCHROME',
    label: 'Monochrome',
    canvasBg: '#FFFFFF',
    surfaceBg: '#F4F4F5',
    nodeFill: '#FAFAFA',
    rootFill: '#111827',
    ink: '#111827',
    ash: '#52525B',
    border: '#D4D4D8',
    navy: '#111827',
    coral: '#3F3F46',
    cobalt: '#52525B',
    teal: '#71717A',
    amber: '#A1A1AA',
    fontHeader: "'Roboto', sans-serif",
    fontBody: "'Roboto', sans-serif",
    nodeFont: '"Roboto", sans-serif',
    swatches: ['#111827', '#3F3F46', '#52525B', '#71717A', '#A1A1AA'],
  },
};

export const PALETTE_KEYS: PaletteKey[] = [
  'sutra',
  'warm',
  'botanical',
  'brand',
  'cobalt',
  'midnight',
  'monochrome',
];

export function getPalette(key: PaletteKey | string): PaletteDef {
  return PALETTES[key as PaletteKey] || PALETTES.sutra;
}

export function applyPaletteToDom(key: PaletteKey): PaletteDef {
  const pal = getPalette(key);
  const rootStyle = document.documentElement.style;
  rootStyle.setProperty('--canvas-bg', pal.canvasBg);
  rootStyle.setProperty('--surface-bg', pal.surfaceBg);
  rootStyle.setProperty('--stone-border', pal.border);
  rootStyle.setProperty('--graphite-ink', pal.ink);
  rootStyle.setProperty('--muted-ash', pal.ash);
  rootStyle.setProperty('--brand-navy', pal.navy);
  rootStyle.setProperty('--brand-coral', pal.coral);
  rootStyle.setProperty('--brand-cobalt', pal.cobalt);
  rootStyle.setProperty('--brand-teal', pal.teal);
  rootStyle.setProperty('--brand-amber', pal.amber);
  rootStyle.setProperty('--font-header', pal.fontHeader);
  rootStyle.setProperty('--font-body', pal.fontBody);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', pal.canvasBg);
  return pal;
}
