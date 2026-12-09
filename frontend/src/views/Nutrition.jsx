import { DEMO } from '../lib/demo.js'
import { useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { Button } from '../components/ui.jsx'
import Icon from '../components/Icon.jsx'
import { t, useLang, dateLocale } from '../lib/i18n.js'
import { todayISO } from '../lib/format.js'
import { useNutrition } from '../lib/nutrition/use-nutrition.jsx'
import { isNutritionDate } from '../lib/nutrition/validate.js'
import { readNutritionView } from '../lib/nutrition/ui-service.js'
import { isTrainingDay } from '../lib/nutrition/training-day.js'
import { useStore } from '../store/useStore.js'
import { PALETTES, PALETTE_ORDER, cleanPalette } from '../lib/palettes.js'
import { setRestAccent } from '../lib/rest-alert.js'
import { ErrorNotice, useRead } from './nutrition/common.jsx'
import Journal from './nutrition/Journal.jsx'
import Bilan from './nutrition/Bilan.jsx'
import Library from './nutrition/Library.jsx'
import Goals from './nutrition/Goals.jsx'
import History, { shiftDay } from './nutrition/History.jsx'
import Backup from './nutrition/Backup.jsx'
import Conflicts from './nutrition/Conflicts.jsx'
import AiConnectors from './nutrition/AiConnectors.jsx'
import '../nutrition.css'

const views = { journal: 'Journal', bilan: 'Overview', foods: 'Personal foods', recipes: 'Recipes', goals: 'Nutrition goals', history: 'History', backup: 'Backup', conflicts: 'Preserved versions', connectors: 'AI connectors' }
const primaryViews = { journal: 'plate', bilan: 'chart', foods: 'magnifier', recipes: 'list' }
const managementViews = ['goals', 'history', 'backup', 'conflicts', 'connectors']
const THEME_MODES = [
  { value: 'dark', icon: 'moon', label: 'Dark' },
  { value: 'light', icon: 'sun', label: 'Light' },
  { value: 'system', icon: 'gear', label: 'System' },
]

function paletteSwatches(palette, resolvedTheme) {
  if (!palette) return { bg: 'var(--bg)', surface: 'var(--surface)', glow: 'var(--acc)' }
  const mode = palette[resolvedTheme] || palette.dark || palette.preview || palette
  return {
    bg: palette.bg ?? mode?.bg ?? 'var(--bg)',
    surface: palette.surface ?? mode?.surface ?? 'var(--surface)',
    glow: palette.glow ?? mode?.glow ?? palette.accentColor ?? mode?.acc ?? 'var(--acc)',
  }
}
const statuses = { loading: 'Loading…', local: 'Nutrition is saved on this device only', pending: 'Nutrition synchronization pending', syncing: 'Synchronizing Nutrition…', synced: 'Nutrition synchronized', offline: 'Offline: Nutrition changes remain on this device', 'auth-required': 'Sign in again to synchronize Nutrition', unsupported: 'This server does not support Nutrition synchronization', deferred: 'Nutrition synchronization deferred', blocked: 'Nutrition synchronization needs attention', 'session-changed': 'Your session changed. Reopen Nutrition for this account.' }

/** Captures library and journal at the same logical head. Progressive readers verify their
 * selected partitions; a concurrent publication causes retry, never mixed-day totals. */
export async function loadNutritionView(service, date, journal) {
  return readNutritionView(service, { date, includeEntries: journal })
}

function SyncStatus({ service, status, retry, attention }) {
  return <section className={`nutrition-sync${attention ? ' nutrition-sync-attention' : ''}`} aria-label={t('Nutrition synchronization')}>
    <div className="nutrition-sync-line"><span className="nutrition-sync-dot" aria-hidden="true" /><p role="status">{t(statuses[status.syncStatus] ?? statuses.blocked)}{!DEMO && status.pending > 0 ? ` · ${t('{0} pending operations', status.pending)}` : ''}{status.busy ? ` · ${t('Saving…')}` : ''}</p>
      {service && status.syncStatus !== 'local' && (attention ? <Button size="sm" disabled={status.busy || status.syncStatus === 'syncing'} onClick={retry}>{t('Retry synchronization')}</Button>
        : <details className="nutrition-sync-details"><summary>{t('Details')}</summary><Button size="sm" disabled={status.busy} onClick={retry}>{t('Retry synchronization')}</Button></details>)}
    </div>
    {status.conflicts > 0 && <p role="alert">{t('Divergent versions were preserved. Open Preserved versions to review them.')}</p>}
  </section>
}

export function NutritionScreen({ service, status, startupError }) {
  useLang()
  const S = useStore(s => s.S)
  const update = useStore(s => s.update)
  const themeMode = S?.theme === 'light' || S?.theme === 'system' ? S.theme : 'dark'
  const resolvedTheme = themeMode === 'light'
    ? 'light'
    : themeMode === 'dark'
      ? 'dark'
      : (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
  const activePalette = cleanPalette(S?.palette)
  const selectPalette = id => {
    const palette = PALETTES?.[id]
    const nextAccent = palette?.accent ?? palette?.defaultAccent
    const shouldSyncAccent = S?.accent !== 'custom' && nextAccent
    update(s => {
      s.palette = id
      if (s.accent !== 'custom' && nextAccent) s.accent = nextAccent
    })
    if (shouldSyncAccent) setRestAccent(nextAccent)
  }
  const nav = useNavigate(), [params, setParams] = useSearchParams(), requested = params.get('view'), view = Object.hasOwn(views, requested) ? requested : 'journal'
  const requestedDate = params.get('date'), date = isNutritionDate(requestedDate) ? requestedDate : todayISO()
  const launchAction = params.get('scan') === '1' ? 'scan' : params.get('add') === '1' ? 'add' : null
  const training = isTrainingDay(S, date)
  const [createFood, setCreateFood] = useState(false), [actionError, setActionError] = useState(null), [suggestedKcal, setSuggestedKcal] = useState(null)
  const needsLibrary = !['backup', 'conflicts', 'connectors'].includes(view)
  const content = useRead(needsLibrary ? service : null, status.revision, { date, view }, () => loadNutritionView(service, date, view === 'journal'))
  const go = (target, day = date) => { setCreateFood(false); setActionError(null); setParams({ view: target, date: day }) }
  const retry = async () => { setActionError(null); try { await service.refresh(); content.reload() } catch (error) { setActionError(error) } }
  const props = { date, data: content.data, service, status }
  const attention = !['synced', 'local'].includes(status.syncStatus) || (!DEMO && status.pending > 0) || status.busy || status.conflicts > 0 || !!status.error
  const syncProps = { service, status, retry, attention }
  return <div className="narrow nutrition">
    {DEMO && <aside className="card" aria-label={t('Demo')}><strong>{t('You’re in the demo')}</strong><p>{t('Example data, stored only in this browser. Go wild and change anything you like.')}</p></aside>}
    <header className="hdr nutrition-header"><div className="nutrition-title"><h1 tabIndex={-1}>{t('Nutrition')}</h1><p className="sub"><time dateTime={date}>{new Date(`${date}T12:00:00`).toLocaleDateString(dateLocale(), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</time></p></div>
      <div className="nutrition-header-actions"><details className="nutrition-tools nutrition-appearance" onKeyDown={event => { if (event.key === 'Escape') { event.currentTarget.open = false; event.currentTarget.querySelector('summary')?.focus(); event.stopPropagation() } }}>
        <summary className="nutrition-appearance-btn" aria-label={t('Appearance')} title={t('Appearance')}><Icon name="palette" /></summary>
        <div className="nutrition-tools-menu nutrition-appearance-menu">
          <div className="nutrition-appearance-section">
            <div className="nutrition-appearance-modes" role="group" aria-label={t('Appearance')}>
              {THEME_MODES.map(opt => (
                <button
                  key={opt.value}
                  type="button"
                  className={`nutrition-appearance-mode${themeMode === opt.value ? ' is-active' : ''}`}
                  aria-pressed={themeMode === opt.value}
                  onClick={() => update(s => { s.theme = opt.value })}
                >
                  <Icon name={opt.icon} />
                  <span>{t(opt.label)}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="nutrition-appearance-section">
            <span className="nutrition-appearance-label">{t('Color theme')}</span>
            <div className="nutrition-theme-pills" role="group" aria-label={t('Color theme')}>
              {PALETTE_ORDER.map(id => {
                const palette = PALETTES?.[id]
                const active = activePalette === id
                const dots = paletteSwatches(palette, resolvedTheme)
                const label = palette?.label || palette?.name || id
                return (
                  <button
                    key={id}
                    type="button"
                    className={`nutrition-theme-pill${active ? ' is-active' : ''}`}
                    aria-pressed={active}
                    onClick={() => selectPalette(id)}
                  >
                    <span className="nutrition-theme-dots" aria-hidden="true">
                      <span style={{ background: dots.bg }} />
                      <span style={{ background: dots.surface }} />
                      <span style={{ background: dots.glow }} />
                    </span>
                    <span className="nutrition-theme-name">{t(label)}</span>
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      </details><details className="nutrition-tools" key={view} onKeyDown={event => { if (event.key === 'Escape') { event.currentTarget.open = false; event.currentTarget.querySelector('summary')?.focus(); event.stopPropagation() } }}>
        <summary aria-current={managementViews.includes(view) ? 'page' : undefined}><Icon name="more" /><span>{t('More')}</span></summary>
        <div className="nutrition-tools-menu">{managementViews.map(key => <Button size="sm" key={key} variant={view === key ? 'tinted' : 'plain'} aria-current={view === key ? 'page' : undefined} onClick={() => go(key)}>{t(views[key])}</Button>)}</div>
      </details><Button size="sm" icon="house" className="nutrition-home" aria-label={t('Home')} onClick={() => nav('/home')}>{t('Home')}</Button></div>
    </header>
    <nav className="nutrition-nav" aria-label={t('Nutrition navigation')}>{Object.entries(primaryViews).map(([key, icon]) => <Button size="sm" icon={icon} key={key} variant={view === key ? 'tinted' : 'plain'} aria-current={view === key ? 'page' : undefined} onClick={() => go(key)}>{t(views[key])}</Button>)}</nav>
    <div className="nutrition-date"><Button size="sm" icon="chevronLeft" disabled={date === '0001-01-01'} aria-label={t('Previous day')} title={t('Previous day')} onClick={() => go(view, shiftDay(date, -1))}><span className="sr-only">{t('Prev')}</span></Button>
      <label><span className="sr-only">{t('Date')}</span><input className="field" type="date" min="0001-01-01" max="9999-12-31" value={date} onChange={e => { if (isNutritionDate(e.target.value)) go(view, e.target.value) }} /></label>
      <Button size="sm" icon="chevronRight" disabled={date === '9999-12-31'} aria-label={t('Next day')} title={t('Next day')} onClick={() => go(view, shiftDay(date, 1))}><span className="sr-only">{t('Next')}</span></Button><Button size="sm" onClick={() => go(view, todayISO())}>{t('Today')}</Button></div>
    {attention && <SyncStatus {...syncProps} />}
    <ErrorNotice error={startupError ?? actionError ?? status.error ?? content.error} />
    {content.error && <Button onClick={content.reload}>{t('Reload')}</Button>}
    <div className="nutrition-content">
      {!service && !startupError && <p role="status">{t('Opening Nutrition storage…')}</p>}
      {service && needsLibrary && !content.data && !content.error && <p role="status">{t('Loading…')}</p>}
      {service && view === 'backup' && <Backup service={service} status={status} />}
      {service && view === 'conflicts' && <Conflicts service={service} status={status} />}
      {service && view === 'connectors' && <AiConnectors />}
      {content.data?.status === 'recovery-required' ? <p role="alert">{t('Storage needs recovery. Your data has not been erased.')}</p> : service && content.data && <>
        {view === 'journal' && <Journal key={date} {...props} isTrainingDay={training} launchAction={launchAction} onClearLaunchAction={() => setParams({ view: 'journal', date }, { replace: true })} onCreateFood={() => { go('foods'); setCreateFood(true) }} />}
        {view === 'bilan' && <Bilan {...props} isTrainingDay={training} openDay={day => go('journal', day)} openGoals={() => go('goals')} onSuggestKcal={setSuggestedKcal} />}
        {(view === 'foods' || view === 'recipes') && <Library key={`${view}:${createFood}`} {...props} kind={view === 'recipes' ? 'recipes' : 'foods'} create={createFood} />}
        {view === 'goals' && <Goals {...props} suggestedKcal={suggestedKcal} openBilan={() => go('bilan')} />}
        {view === 'history' && <History {...props} openDay={day => go('journal', day)} />}
      </>}
    </div>
    {!attention && <SyncStatus {...syncProps} />}
  </div>
}
export default function Nutrition() {
  const { service, status, error } = useNutrition()
  return <NutritionScreen key={service?.store.scopeId ?? 'opening'} service={service} status={status} startupError={error} />
}
