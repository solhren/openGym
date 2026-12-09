// Color themes (surface + atmosphere palettes across dark and light modes).

export const DEFAULT_PALETTE = 'classic'

export const PALETTE_ORDER = ['classic', 'emerald', 'midnight', 'aurora', 'ember', 'ocean', 'sakura']

export const PALETTES = {
  classic: {
    label: 'Classic',
    accent: 'lime',
    dark: { bg: '#000000', surface: '#1c1c1e', surface2: '#2c2c2e', label: '#ffffff', label2: 'rgba(235,235,245,.60)', glow: '#30d158' },
    light: { bg: '#f2f2f7', surface: '#ffffff', surface2: '#ececef', label: '#000000', label2: 'rgba(60,60,67,.60)', glow: '#34c759' },
  },
  emerald: {
    label: 'Emerald Forest',
    accent: 'emerald',
    dark: { bg: '#071310', surface: '#112721', surface2: '#19362e', label: '#f0fdf8', label2: 'rgba(209,250,229,.78)', glow: '#10b981' },
    light: { bg: '#edf7f3', surface: '#ffffff', surface2: '#e0f1ea', label: '#08241c', label2: 'rgba(11,46,35,.76)', glow: '#059669' },
  },
  midnight: {
    label: 'Midnight Slate',
    accent: 'sky',
    dark: { bg: '#090e1a', surface: '#152036', surface2: '#1e2d4a', label: '#f8fafc', label2: 'rgba(203,213,225,.78)', glow: '#38bdf8' },
    light: { bg: '#eef4fb', surface: '#ffffff', surface2: '#e1ecf7', label: '#0f172a', label2: 'rgba(30,41,59,.76)', glow: '#0284c7' },
  },
  aurora: {
    label: 'Aurora Amethyst',
    accent: 'violet',
    dark: { bg: '#0e0b1e', surface: '#1c1738', surface2: '#26204b', label: '#f8f7ff', label2: 'rgba(221,214,254,.78)', glow: '#a78bfa' },
    light: { bg: '#f4f1fe', surface: '#ffffff', surface2: '#eae4fc', label: '#1e1338', label2: 'rgba(46,16,101,.76)', glow: '#7c3aed' },
  },
  ember: {
    label: 'Ember Terracotta',
    accent: 'orange',
    dark: { bg: '#130e0b', surface: '#241b16', surface2: '#32261f', label: '#fdf8f5', label2: 'rgba(245,222,208,.78)', glow: '#f97316' },
    light: { bg: '#f8f3ed', surface: '#ffffff', surface2: '#efe6dc', label: '#23160d', label2: 'rgba(67,40,24,.78)', glow: '#ea580c' },
  },
  ocean: {
    label: 'Ocean Lagoon',
    accent: 'teal',
    dark: { bg: '#061318', surface: '#102833', surface2: '#163644', label: '#f0fdfa', label2: 'rgba(186,230,253,.78)', glow: '#22d3ee' },
    light: { bg: '#ebf7fa', surface: '#ffffff', surface2: '#dcf0f5', label: '#082833', label2: 'rgba(14,65,82,.78)', glow: '#0891b2' },
  },
  sakura: {
    label: 'Sakura Rose',
    accent: 'pink',
    dark: { bg: '#140c12', surface: '#261722', surface2: '#352130', label: '#fdf2f8', label2: 'rgba(251,207,232,.78)', glow: '#f472b6' },
    light: { bg: '#fbf0f5', surface: '#ffffff', surface2: '#f4e2eb', label: '#2e0d1d', label2: 'rgba(80,22,50,.78)', glow: '#db2777' },
  },
}

/** Return a valid palette key, falling back to DEFAULT_PALETTE. */
export function cleanPalette(v) {
  return typeof v === 'string' && Object.hasOwn(PALETTES, v) ? v : DEFAULT_PALETTE
}

/** Apply `palette` to `el.dataset.palette` (omitting classic) and return the cleaned id. */
export function applyPalette(el, v) {
  const id = cleanPalette(v)
  if (id === DEFAULT_PALETTE) delete el.dataset.palette
  else el.dataset.palette = id
  return id
}

/** Browser theme-color hex for the active palette and resolved theme ('dark' | 'light'). */
export function paletteThemeColor(palette, resolvedTheme) {
  return PALETTES[cleanPalette(palette)][resolvedTheme === 'light' ? 'light' : 'dark'].bg
}
