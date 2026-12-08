// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { beforeEach, afterEach, test, expect } from 'vitest'
import { IntakeIndicators } from './Journal.jsx'
import { daySummary } from '../../lib/nutrition/ui-service.js'
import { entry, food } from '../../lib/nutrition/fixtures.test-util.js'
import { setLang, t } from '../../lib/i18n.js'
import { useUI } from '../../store/useUI.js'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const day = '2026-10-10', nutrients = ['kcal', 'protein', 'carbs', 'fat']
const consumed = { kcal: 190, protein: 6.5, carbs: 30, fat: 3.5 }
const goal = targets => ({ schemaVersion: 1, id: 'goal', start: day, end: null, mode: 'custom', targets })
let host, root, style, viewport, theme
beforeEach(async () => {
  await setLang('en', false)
  viewport = { width: window.innerWidth, height: window.innerHeight }; theme = document.documentElement.dataset.theme
  style = document.createElement('style')
  // Read project styles directly: Vitest's default CSS stub is not a stylesheet,
  // and Vite rewrites new URL(...css, import.meta.url) to an asset URL.
  style.textContent = readFileSync('src/index.css', 'utf8') + '\n' + readFileSync('src/nutrition.css', 'utf8')
  document.head.append(style)
  host = document.createElement('div'); host.className = 'nutrition'; document.body.append(host); root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); style.remove(); window.happyDOM.setWindowSize(viewport)
  if (theme === undefined) delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = theme
  await setLang('en', false)
})
async function show(goals = [], rows = [entry()], options = {}) {
  const summary = daySummary(rows, goals, day, options)
  await act(async () => root.render(<IntakeIndicators summary={summary} />))
  return summary
}
const cards = () => [...host.querySelector('.nutrition-indicators').children]

test('absent goals show one discreet message per nutrient without unknown targets or remaining values', async () => {
  await show()
  expect(cards()).toHaveLength(4)
  for (const card of cards()) {
    expect([...card.querySelectorAll('p')].map(p => p.textContent)).toEqual(['No goal defined'])
    expect(card.querySelector('p').classList.contains('muted')).toBe(true)
  }
  expect(host.querySelector('progress')).toBeNull(); expect(host.querySelector('.nutrition-goal-over')).toBeNull()
})
test('partial targets distinguish explicit null and omitted targets from a defined calorie target', async () => {
  await show([goal({ kcal: 200, protein: null })])
  expect(cards()[0].textContent).toContain('10 remaining')
  for (const card of cards().slice(1)) expect([...card.querySelectorAll('p')].map(p => p.textContent)).toEqual(['No goal defined'])
  expect(host.querySelectorAll('progress')).toHaveLength(1)
})
test.each([['below', 1], ['equal', 0], ['above', -1]])('all four nutrients %s their goals use explicit text and warn only for exceedance', async (state, offset) => {
  const summary = await show([goal(Object.fromEntries(nutrients.map(k => [k, consumed[k] + offset])))])
  for (const [i, key] of nutrients.entries()) {
    expect(summary.remaining[key]).toBe(offset)
    const message = cards()[i].querySelector('p:last-of-type')
    expect(message.textContent).toBe(state === 'above' ? '1 over goal' : `${offset} remaining`)
    expect(message.classList.contains('nutrition-goal-over')).toBe(state === 'above')
    expect(cards()[i].querySelector('progress').value).toBe(Math.min(consumed[key], summary.goal.targets[key]))
  }
})
test.each([['positive', [entry()]], ['empty', []]])('zero targets remain defined with %s intake, without zero-max progress bars', async (state, rows) => {
  const summary = await show([goal(Object.fromEntries(nutrients.map(k => [k, 0])))], rows)
  for (const [i, key] of nutrients.entries()) {
    expect(cards()[i].textContent).toContain('Goal: 0')
    expect(cards()[i].textContent).not.toContain('No goal defined')
    expect(cards()[i].querySelector('.nutrition-goal-over') !== null).toBe(state === 'positive')
    expect(summary.remaining[key]).toBe(state === 'positive' ? -consumed[key] : 0)
  }
  expect(host.querySelector('progress')).toBeNull()
})
test('unknown consumption with defined targets stays unavailable rather than becoming a false exceedance', async () => {
  await show([goal(consumed)], [entry({ snapshot: food({ nutrients: Object.fromEntries(nutrients.map(k => [k, null])) }) })])
  for (const card of cards()) {
    expect(card.textContent).toContain('Remaining value unavailable')
    expect(card.textContent).not.toContain('No goal defined')
  }
  expect(host.querySelector('.nutrition-goal-over')).toBeNull(); expect(host.querySelector('progress')).toBeNull()
})
test('overlapping goals preserve the explicit conflict and are not presented as absent', async () => {
  await show([goal(consumed), { ...goal(consumed), id: 'other' }])
  expect(host.querySelector('[role="alert"]').textContent).toContain('Several goals cover this day')
  expect(host.textContent).not.toContain('No goal defined'); expect(host.querySelector('.nutrition-goal-over')).toBeNull()
})
test('French absence text matches the requested wording for all four indicators', async () => {
  await setLang('fr', false); await show()
  for (const card of cards()) expect(card.querySelector('p').textContent).toBe('Pas d’objectif défini')
  expect(host.textContent).not.toContain(t('Remaining value unavailable'))
})
// happy-dom verifies media-query/style application, but has no layout engine. These assertions
// do not prove pixel fit, absence of horizontal overflow, or physical mobile rendering.
test.each([320, 390, 768, 1280])('indicator grid applies responsive rules at %i px', async width => {
  window.happyDOM.setWindowSize({ width, height: 800 }); await show([goal({ kcal: 0 })])
  const style = window.getComputedStyle(host.querySelector('.nutrition-indicators'))
  expect(style.gridTemplateColumns.replace(/\s/g, '')).toBe('repeat(3,minmax(0,1fr))')
  expect(window.getComputedStyle(cards()[0]).gridColumn).toBe('1 / -1')
  expect(window.getComputedStyle(cards()[0]).minWidth).toBe('0')
  expect(cards()).toHaveLength(4)
})

test('active goal shows Training day vs Rest day badge and applies trainingTargets override', async () => {
  const dualGoal = {
    ...goal({ kcal: 2000, protein: 140, carbs: 200, fat: 65 }),
    trainingTargets: { kcal: 2400, carbs: 300 },
  }
  await show([dualGoal], [entry()], { isTrainingDay: false })
  expect(host.querySelector('.nutrition-day-badge')?.textContent).toBe('Rest day')
  expect(cards()[0].textContent).toContain('1,810 remaining')
  expect(cards()[2].textContent).toContain('170 remaining')

  await show([dualGoal], [entry()], { isTrainingDay: true })
  expect(host.querySelector('.nutrition-day-badge')?.textContent).toBe('Training day')
  expect(host.querySelector('.nutrition-day-badge')?.classList.contains('is-training')).toBe(true)
  expect(cards()[0].textContent).toContain('2,210 remaining')
  expect(cards()[2].textContent).toContain('270 remaining')
})

test('fiber indicator renders as fifth card whenever activeTargets.fiber is defined', async () => {
  await show([goal({ kcal: 2000, protein: 140, carbs: 200, fat: 65, fiber: 30 })], [entry()])
  expect(cards()).toHaveLength(5)
  const fiberCard = cards()[4]
  expect(fiberCard.classList.contains('nutrition-indicator-fiber')).toBe(true)
  expect(fiberCard.querySelector('h2').textContent).toBe('Fiber')
  expect(fiberCard.textContent).toContain('25 remaining')
  expect(fiberCard.querySelector('progress').max).toBe(30)
  expect(fiberCard.querySelector('progress').value).toBe(5)
})

test('sugar chip shows in summary without a sugar goal and promotes to goal card when targets.sugar is set', async () => {
  await show([goal({ kcal: 2000, protein: 140, carbs: 200, fat: 65 })], [entry()])
  expect(cards()).toHaveLength(4)
  const sugarChip = host.querySelector('[data-submacro="sugar"]')
  expect(sugarChip).toBeTruthy()
  expect(sugarChip.textContent).toContain('Sugar')
  expect(sugarChip.textContent).toContain('0.5 g')

  await show([goal({ kcal: 2000, protein: 140, carbs: 200, fat: 65, sugar: 40 })], [entry()])
  expect(cards()).toHaveLength(5)
  expect(host.querySelector('[data-submacro="sugar"]')).toBeNull()
  const sugarCard = host.querySelector('.nutrition-indicator-sugar')
  expect(sugarCard).toBeTruthy()
  expect(sugarCard.textContent).toContain('39.5 remaining')
})

test('partial unknown nutrients display known subtotals and a discreet badge without Unknown g or noisy paragraph', async () => {
  const known = entry({ id: 'known-1', snapshot: food({ id: 'f-known', nutrients: { kcal: 200, protein: 20, carbs: 30, fat: 5, fiber: 6, sugar: 4, saturatedFat: 1, sodium: 0.2 } }), quantity: { amount: 100, unit: 'g' } })
  const partial = entry({ id: 'partial-1', snapshot: food({ id: 'f-partial', nutrients: { kcal: 150, protein: null, carbs: 20, fat: 3, fiber: null, sugar: null, saturatedFat: null, sodium: null } }), quantity: { amount: 100, unit: 'g' } })

  // 1) With protein & fiber targets: show known subtotals (20 g, 6 g), progress, remaining, and amber pastille
  await show([goal({ kcal: 2000, protein: 140, carbs: 200, fat: 65, fiber: 30 })], [known, partial])
  expect(host.textContent).not.toContain('Unknown g')
  const proteinCard = host.querySelector('.nutrition-indicator-protein')
  expect(proteinCard.textContent).toContain('20 g')
  expect(proteinCard.textContent).toContain('120 remaining')
  expect(proteinCard.querySelector('progress').value).toBe(20)
  expect(proteinCard.querySelectorAll('p')).toHaveLength(2)
  const proteinBadge = proteinCard.querySelector('.nutrition-partial-badge[data-partial-missing="1"]')
  expect(proteinBadge).toBeTruthy()
  expect(proteinBadge.textContent).toBe('')
  expect(proteinBadge.getAttribute('title')).toContain('1 entries have unknown values')
  expect(proteinBadge.getAttribute('title')).toContain('20')

  const fiberBadge = host.querySelector('.nutrition-indicator-fiber .nutrition-partial-badge[data-partial-missing="1"]')
  expect(fiberBadge).toBeTruthy()
  expect(host.querySelector('.nutrition-indicator-fiber').textContent).toContain('6 g')
  expect(host.querySelector('.nutrition-indicator-fiber').textContent).toContain('24 remaining')

  // Sugar untargeted submacro chip also displays known subtotal + pastille
  const sugarChip = host.querySelector('[data-submacro="sugar"]')
  expect(sugarChip.textContent).toContain('4 g')
  expect(sugarChip.querySelector('.nutrition-partial-badge[data-partial-missing="1"]')).toBeTruthy()

  // Tapping the pastille triggers localized toast
  await setLang('fr', false)
  await show([goal({ kcal: 2000, protein: 140, carbs: 200, fat: 65 })], [known, partial])
  expect(host.textContent).not.toContain('Inconnu g')
  const frProteinBadge = host.querySelector('.nutrition-indicator-protein .nutrition-partial-badge')
  await act(async () => { frProteinBadge.click() })
  expect(useUI.getState().toastMsg).toContain('1 entrées ont des valeurs inconnues')
  expect(useUI.getState().toastMsg).toContain('20')
})
