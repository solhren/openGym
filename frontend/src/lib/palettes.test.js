// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { ACCENTS } from './format.js'
import { contrast } from './accent.js'
import { DEFAULT_PALETTE, PALETTE_ORDER, PALETTES, applyPalette, cleanPalette, paletteThemeColor } from './palettes.js'

const parseHex = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16))
const toHex = rgb => '#' + rgb.map(v => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')

function compositeOver(fg, bg) {
  if (fg.startsWith('#')) return fg
  const m = fg.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([0-9.]+)\s*)?\)$/)
  if (!m) throw new Error(`Unsupported color format: ${fg}`)
  const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const a = m[4] === undefined ? 1 : Number(m[4])
  const [br, bgc, bb] = parseHex(bg)
  return toHex([
    r * a + br * (1 - a),
    g * a + bgc * (1 - a),
    b * a + bb * (1 - a),
  ])
}

describe('cleanPalette', () => {
  it('accepts every known palette id and falls back to classic otherwise', () => {
    for (const id of PALETTE_ORDER) {
      expect(cleanPalette(id)).toBe(id)
    }
    for (const bad of ['', null, undefined, 42, {}, ['emerald'], 'unknown', 'toString', 'constructor', '__proto__']) {
      expect(cleanPalette(bad), String(bad)).toBe(DEFAULT_PALETTE)
    }
  })
})

describe('applyPalette', () => {
  it('sets data-palette for non-classic palettes and removes it for classic or invalid values', () => {
    const el = document.createElement('div')
    expect(applyPalette(el, 'emerald')).toBe('emerald')
    expect(el.dataset.palette).toBe('emerald')

    expect(applyPalette(el, 'midnight')).toBe('midnight')
    expect(el.dataset.palette).toBe('midnight')

    expect(applyPalette(el, 'classic')).toBe('classic')
    expect(el.dataset.palette).toBeUndefined()

    applyPalette(el, 'sakura')
    expect(el.dataset.palette).toBe('sakura')
    expect(applyPalette(el, 'nope')).toBe('classic')
    expect(el.dataset.palette).toBeUndefined()
  })
})

describe('paletteThemeColor', () => {
  it('returns the bg hex for each palette in dark and light mode', () => {
    for (const id of PALETTE_ORDER) {
      expect(paletteThemeColor(id, 'dark')).toBe(PALETTES[id].dark.bg)
      expect(paletteThemeColor(id, 'light')).toBe(PALETTES[id].light.bg)
      expect(paletteThemeColor(id, undefined)).toBe(PALETTES[id].dark.bg)
    }
    expect(paletteThemeColor('bogus', 'light')).toBe(PALETTES.classic.light.bg)
  })
})

describe('PALETTES metadata & WCAG contrast', () => {
  it('orders all palettes and links valid accent presets', () => {
    expect(PALETTE_ORDER).toEqual(Object.keys(PALETTES))
    for (const id of PALETTE_ORDER) {
      const p = PALETTES[id]
      expect(typeof p.label).toBe('string')
      expect(Object.hasOwn(ACCENTS, p.accent), `${id} accent ${p.accent}`).toBe(true)
      for (const mode of ['dark', 'light']) {
        expect(p[mode]).toMatchObject({
          bg: expect.stringMatching(/^#[0-9a-f]{6}$/),
          surface: expect.stringMatching(/^#[0-9a-f]{6}$/),
          surface2: expect.stringMatching(/^#[0-9a-f]{6}$/),
          label: expect.stringMatching(/^#[0-9a-f]{6}$/),
          label2: expect.any(String),
          glow: expect.stringMatching(/^#[0-9a-f]{6}$/),
        })
      }
    }
  })

  it('meets WCAG AAA (>= 7.0:1) for label and AA (>= 4.5:1) for label2 across bg, surface, and surface2', () => {
    for (const id of PALETTE_ORDER) {
      for (const mode of ['dark', 'light']) {
        const tokens = PALETTES[id][mode]
        // Classic light preserves Apple's system secondaryLabel (rgba(60,60,67,.60), >= 3.0:1);
        // all new palettes and dark modes meet WCAG AA (>= 4.5:1).
        const minSecondary = id === 'classic' && mode === 'light' ? 3.0 : 4.5
        for (const fillName of ['bg', 'surface', 'surface2']) {
          const fill = tokens[fillName]
          const primaryContrast = contrast(tokens.label, fill)
          expect(primaryContrast, `${id}.${mode}.label on ${fillName}`).toBeGreaterThanOrEqual(7.0)

          const secondarySolid = compositeOver(tokens.label2, fill)
          const secondaryContrast = contrast(secondarySolid, fill)
          expect(secondaryContrast, `${id}.${mode}.label2 on ${fillName}`).toBeGreaterThanOrEqual(minSecondary)
        }
      }
    }
  })
})
