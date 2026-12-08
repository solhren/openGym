import { useEffect, useId, useRef, useState } from 'react'
import { Button, TextField } from '../../components/ui.jsx'
import { dateLocale, t } from '../../lib/i18n.js'
import { NUTRIENTS } from '../../lib/nutrition/contracts.js'
import { quantityOptions, quantityValue } from '../../lib/nutrition/ui-service.js'
import { canonicalJson } from '../../lib/nutrition/persistence-contract.js'
import { useUI } from '../../store/useUI.js'

export const labels = { kcal: 'Calories', protein: 'Protein', carbs: 'Carbohydrates', fat: 'Fat', fiber: 'Fiber', sugar: 'Sugar', saturatedFat: 'Saturated fat', sodium: 'Sodium' }
export const meals = { breakfast: 'Breakfast', lunch: 'Lunch', dinner: 'Dinner', snack: 'Snacks' }
export const fmt = n => n == null ? t('Unknown') : new Intl.NumberFormat(dateLocale(), { maximumFractionDigits: 1 }).format(n)
/** Presentation only: remaining values come from the engine. Zero is a defined target;
 * unknown intake and overlapping goals must not become a false exceedance. */
export function GoalStatus({ target, remaining, overlapping = false, children }) {
  if (overlapping) return <p className="muted">{t('Overlapping goals')}</p>
  if (target == null) return <p className="muted">{t('No goal defined')}</p>
  return <><p>{t('Goal')}: {fmt(target)}</p>{children}
    <p className={remaining < 0 ? 'nutrition-goal-over' : undefined}>{remaining == null ? t('Remaining value unavailable') : remaining < 0 ? t('{0} over goal', fmt(-remaining)) : t('{0} remaining', fmt(remaining))}</p>
  </>
}
export function errorText(error) {
  const codes = error?.issues?.map(i => i.code) ?? []
  if (codes.includes('server_mount_scope_mismatch')) return t('This Nutrition storage belongs to another server installation. Open the original installation or use a separate account.')
  if (codes.includes('legacy_mount_scope_requires_transfer')) return t('Existing Nutrition data cannot be assigned safely to this server path. Keep it and request an explicit transfer.')
  if (codes.includes('target_required')) return t('Enter at least one nutrition target.')
  if (codes.includes('positive_number_required')) return t('Quantities, yields and density must be greater than zero.')
  if (codes.includes('exceeds_parent_nutrient')) return t('Sugar cannot exceed carbohydrates; saturated fat cannot exceed fat.')
  if (codes.includes('exceeds_reference_mass')) return t('Nutrient grams cannot exceed the reference weight.')
  if (error?.name === 'QuotaExceededError' || codes.some(c => c.includes('quota') || c.includes('space'))) return t('Storage is full. Export a backup before freeing space.')
  if (codes.some(c => ['record_changed', 'stale_root', 'stale_restore_preview', 'read_invalidated'].includes(c))) return t('Data changed elsewhere. Reload and review before saving.')
  if (codes.some(c => c.includes('session') || c.includes('auth'))) return t('Your session changed. Reopen Nutrition for this account.')
  if (codes.some(c => c.includes('recovery') || c.includes('checksum') || c.includes('missing_partition'))) return t('Storage needs recovery. Your data has not been erased.')
  if (codes.some(c => c.includes('large') || c.includes('limit'))) return t('The data exceeds the supported size. No changes were applied.')
  return t('Unable to complete this action. Check the values and try again.')
}
export const ErrorNotice = ({ error }) => error ? <p className="nutrition-error" role="alert">{errorText(error)}</p> : null
export const Field = ({ label, children }) => <label className="nutrition-field"><span>{t(label)}</span>{children}</label>
export function Decimal({ label, value, onChange, required = false }) {
  return <Field label={label}><TextField inputMode="decimal" value={value} onChange={e => onChange(e.target.value)} required={required} maxLength={24} /></Field>
}
export function Select({ label, value, onChange, options, disabled = false }) {
  return <Field label={label}><select className="field" value={value} disabled={disabled} onChange={e => onChange(e.target.value)}>{options.map(o => <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>)}</select></Field>
}
export function NutrientFields({ values, setValues }) {
  return <><p className="muted small">{t('Empty nutrient values stay unknown. All nutrients except calories are in grams.')}</p>
    <div className="nutrition-grid">{NUTRIENTS.map(k => <Decimal key={k} label={labels[k]} value={values[k] ?? ''} onChange={v => setValues({ ...values, [k]: v })} />)}</div></>
}
export function resolveNutrientDisplay(summary, key) {
  const count = summary?.count ?? 0
  const missingCount = summary?.missing?.[key] ?? 0
  const strict = summary?.totals?.[key]
  if (strict != null) return { value: strict, partial: false, missingCount: 0 }
  if (count > 0 && missingCount > 0 && missingCount < count) {
    return { value: summary?.knownTotals?.[key] ?? 0, partial: true, missingCount }
  }
  return { value: count === 0 ? 0 : null, partial: false, missingCount }
}
export function PartialBadge({ missing, known }) {
  if (!(missing > 0)) return null
  const msg = t('{0} entries have unknown values; known subtotal: {1}', missing, fmt(known))
  return (
    <span
      className="nutrition-partial-badge"
      data-partial-missing={missing}
      role="img"
      title={msg}
      aria-label={msg}
      onClick={e => {
        e.stopPropagation()
        useUI.getState().toast(msg)
      }}
    />
  )
}
export function NutrientValues({ values, summary = null }) {
  if (summary) {
    const extra = ['sugar', 'fiber', 'saturatedFat', 'sodium'].filter(k => resolveNutrientDisplay(summary, k).value != null)
    return (
      <dl className="nutrition-values">
        {['kcal', 'protein', 'carbs', 'fat', ...extra].map(k => {
          const { value, partial, missingCount } = resolveNutrientDisplay(summary, k)
          return (
            <div key={k}>
              <dt>{t(labels[k])}</dt>
              <dd>
                {fmt(value)}
                {value != null ? ` ${k === 'kcal' ? 'kcal' : 'g'}` : ''}
                {partial && <PartialBadge missing={missingCount} known={value} />}
              </dd>
            </div>
          )
        })}
      </dl>
    )
  }
  const extra = ['sugar', 'fiber', 'saturatedFat', 'sodium'].filter(k => values?.[k] != null)
  return (
    <dl className="nutrition-values">
      {['kcal', 'protein', 'carbs', 'fat', ...extra].map(k => {
        const value = values?.[k]
        return (
          <div key={k}>
            <dt>{t(labels[k])}</dt>
            <dd>{fmt(value)}{value != null ? ` ${k === 'kcal' ? 'kcal' : 'g'}` : ''}</dd>
          </div>
        )
      })}
    </dl>
  )
}
const isPortionOption = value => typeof value === 'string' && (value.startsWith('portion:') || value === 'serving')
export function QuantityFields({ snapshot, amount, setAmount, option, setOption }) {
  const options = quantityOptions(snapshot).map(value => ({ value,
    label: value.startsWith('portion:') ? snapshot.portions.find(p => `portion:${p.id}` === value)?.label : value === 'serving' ? t('Servings') : value }))
  // Removing a default portion or changing compatible units must not let a select
  // visually show its first valid option while the draft still has an invalid one.
  if (!options.some(item => item.value === option)) options.unshift({ value: option, label: t('Choose a compatible unit'), disabled: true })
  const handleOptionChange = nextOption => {
    setOption(nextOption)
    if (!isPortionOption(option) && isPortionOption(nextOption)) {
      setAmount('1')
    } else if (
      isPortionOption(option) &&
      (nextOption === 'g' || nextOption === 'ml') &&
      Number(String(amount ?? '').trim().replace(',', '.')) === 1
    ) {
      setAmount(String(snapshot?.reference?.amount ?? 100))
    }
  }
  return <div className="nutrition-grid"><Decimal label="Quantity" value={amount} onChange={setAmount} required />
    <Select label="Unit" value={option} onChange={handleOptionChange} options={options} /></div>
}
export const quantityText = (snapshot, q) => `${fmt(q.amount)} ${q.unit === 'portion' ? snapshot.portions.find(p => p.id === q.portionId)?.label : q.unit === 'serving' ? t('Servings') : q.unit}`
export const formQuantity = q => ({ amount: String(q.amount), option: q.unit === 'portion' ? `portion:${q.portionId}` : q.unit })
export { quantityValue }

/** Inline editor: focus moves to its first field, Escape cancels, and closing restores
 * the invoker if it still exists. No hidden modal or focus trap is needed. */
export function Editor({ title, close, onSave, busy, children }) {
  const ref = useRef(null), saving = useRef(false), alive = useRef(true), [error, setError] = useState(null)
  useEffect(() => {
    const invoker = document.activeElement
    const pane = ref.current?.closest('.nutrition')
    ref.current?.querySelector('input, select, button')?.focus()
    alive.current = true
    return () => {
      alive.current = false
      if (invoker?.isConnected && invoker !== document.body) invoker.focus()
      else requestAnimationFrame(() => { if (pane?.isConnected) pane.querySelector('h1')?.focus({ preventScroll: true }) })
    }
  }, [])
  const submit = async e => {
    e.preventDefault()
    if (saving.current || busy) return
    saving.current = true; setError(null)
    try { await onSave(); if (alive.current) close() } catch (failure) { if (alive.current) setError(failure) }
    finally { saving.current = false }
  }
  return <section className="card nutrition-editor" aria-label={t(title)} ref={ref} onKeyDown={e => { if (e.key === 'Escape' && !busy && !saving.current) { e.stopPropagation(); close() } }}>
    <h2>{t(title)}</h2><form onSubmit={submit}><fieldset disabled={busy}>{children}
      <ErrorNotice error={error} /><div className="nutrition-actions"><Button variant="primary" type="submit" disabled={busy}>{busy ? t('Saving…') : t('Save')}</Button>
        <Button type="button" onClick={close} disabled={busy}>{t('Cancel')}</Button></div></fieldset></form></section>
}
export function DeleteAction({ name, remove, busy, compact = false }) {
  const [confirm, setConfirm] = useState(false), [error, setError] = useState(null), pending = useRef(false)
  const trigger = useRef(null), cancel = useRef(null), restoreFocus = useRef(false), promptId = useId()
  useEffect(() => {
    if (confirm) cancel.current?.focus()
    else if (restoreFocus.current) { restoreFocus.current = false; trigger.current?.focus() }
  }, [confirm])
  const dismiss = () => { restoreFocus.current = true; setConfirm(false) }
  return <>{confirm ? <div className="nutrition-confirm" role="group" aria-label={t('Delete {0}', name)} aria-describedby={promptId} onKeyDown={event => {
    if (event.key === 'Escape' && !busy && !pending.current) { event.stopPropagation(); event.preventDefault(); dismiss() }
  }}><p id={promptId}>{t('Delete {0}? Historical food snapshots are preserved.', name)}</p>
    <Button variant="danger" disabled={busy} onClick={async () => { if (pending.current) return; pending.current = true; setError(null); try { await remove(); setConfirm(false) } catch (e) { setError(e) } finally { pending.current = false } }}>{t('Delete')}</Button>
    <Button ref={cancel} disabled={busy} onClick={dismiss}>{t('Cancel')}</Button></div> : <Button ref={trigger} size="sm" icon={compact ? 'trash' : undefined} className={compact ? 'nutrition-icon-action' : ''} disabled={busy} onClick={() => setConfirm(true)} aria-label={t('Delete {0}', name)} title={compact ? t('Delete {0}', name) : undefined}>{compact ? <span className="sr-only">{t('Delete')}</span> : t('Delete')}</Button>}
    <ErrorNotice error={error} /></>
}
export function useRead(service, revision, descriptor, load) {
  const key = canonicalJson(descriptor), [result, setResult] = useState(null), [retry, setRetry] = useState(0)
  useEffect(() => {
    let active = true
    if (service) load().then(data => { if (active) setResult({ service, key, data }) }, error => { if (active) setResult({ service, key, error }) })
    return () => { active = false }
  }, [service, revision, key, retry])
  const owned = result?.service === service && result?.key === key ? result : null
  return { data: owned?.data ?? null, error: owned?.error ?? null, reload: () => setRetry(n => n + 1) }
}

/** Attribution follows immutable snapshots, including locally reused/deleted products. */
export function FoodSource({ food }) {
  const candidates = food?.kind === 'recipe' ? food.ingredientSources ?? [] : [{ name: food?.name, source: food?.source }]
  const sources = new Map(candidates.filter(item => item.source?.kind === 'open-food-facts').map(item => [item.source.url, item]))
  const publicSources = new Map(candidates.filter(item => ['wger','ciqual'].includes(item.source?.publicCatalogImport?.provider)).map(item => [item.source.externalId,item]))
  const licenses = { 'Etalab-2.0':'https://spdx.org/licenses/etalab-2.0.html', 'CC0-1.0':'https://creativecommons.org/publicdomain/zero/1.0/', 'CC-BY-SA-3.0':'https://creativecommons.org/licenses/by-sa/3.0/', 'CC-BY-SA-4.0':'https://creativecommons.org/licenses/by-sa/4.0/', 'CC-BY-4.0':'https://creativecommons.org/licenses/by/4.0/', 'ODbL-1.0':'https://opendatacommons.org/licenses/odbl/1-0/' }
  return <>{[...sources.values()].map(item => {
    // Portable provenance is JSON, not a guarantee that a restored URL is safe to open.
    let href = null
    try {
      const url = new URL(item.source.url)
      if (['https://world.openfoodfacts.org', 'https://world.openfoodfacts.net'].includes(url.origin) && !url.username && !url.password && /^\/product\/\d{8,14}$/.test(url.pathname) && !url.search && !url.hash) href = url.href
    } catch { /* Retain attribution text without making an invalid source navigable. */ }
    return <p className="muted small" key={item.source.url}>{food.kind === 'recipe' ? `${item.name} · ` : ''}{href ? <a href={href} target="_blank" rel="noopener noreferrer">{t('Source: Open Food Facts contributors')}</a> : t('Source: Open Food Facts contributors')} · ODbL / DbCL</p>
  })}{[...publicSources.values()].map(item => {
    const source=item.source, provenance=source.publicCatalogImport, license=source.license
    const credit = value => typeof value === 'string' && value.length <= 10000 ? value : ''
    const url=typeof license?.id==='string' ? licenses[license.id] : null
    // Render supplied credits as text. Only fixed licence URLs are clickable;
    // arbitrary links in portable/restored provenance never become navigation.
    return <details className="muted small nutrition-source" key={source.externalId}><summary>{food.kind==='recipe'?`${item.name} · `:''}{provenance.provider==='ciqual'?'Ciqual':'wger'} · {credit(provenance.sourceName) || provenance.provider} · {credit(license?.id)}</summary>
      <p>{credit(license?.attribution)}</p>{credit(provenance.licenseMetadata?.title) && <p>{provenance.licenseMetadata.title}</p>}
      {[...new Set([source.url,provenance.sourceUrl,provenance.licenseMetadata?.authorUrl,provenance.licenseMetadata?.objectUrl,provenance.licenseMetadata?.derivativeUrl].filter(v=>typeof v==='string'&&v))].map(uri=><p key={uri}>{uri}</p>)}
      {url && <a href={url} target="_blank" rel="noopener noreferrer">{license.id}</a>}</details>
  })}</>
}
