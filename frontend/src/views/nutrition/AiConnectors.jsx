import { useCallback, useEffect, useRef, useState } from 'react'
import Icon from '../../components/Icon.jsx'
import { Button, TextField } from '../../components/ui.jsx'
import { api } from '../../lib/api.js'
import { copyText } from '../../lib/clipboard.js'
import { DEMO } from '../../lib/demo.js'
import { dateLocale, t, useLang } from '../../lib/i18n.js'
import { useStore } from '../../store/useStore.js'
import { ErrorNotice, Field, Select } from './common.jsx'

const DEFAULT_OAUTH_CLIENT_ID = 'opengym-nutrition-public'

function formatWhen(value) {
  if (value == null || value === '') return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  try {
    return date.toLocaleDateString(dateLocale(), { day: 'numeric', month: 'short', year: 'numeric' })
  } catch {
    return date.toISOString().slice(0, 10)
  }
}

function scopeLabel(raw) {
  const scopes = Array.isArray(raw) ? raw : String(raw || '').split(/[\s,]+/).filter(Boolean)
  return scopes.includes('nutrition:write') ? t('Read and write') : t('Read only')
}

function tokenPrefixText(prefix) {
  if (!prefix) return ''
  return prefix.endsWith('…') || prefix.endsWith('...') ? prefix : `${prefix}…`
}

function extractCreatedSecret(res) {
  if (typeof res?.token === 'string') return res.token
  if (typeof res?.secret === 'string') return res.secret
  if (typeof res?.rawToken === 'string') return res.rawToken
  if (typeof res?.accessToken === 'string') return res.accessToken
  return ''
}

function extractCreatedRecord(res, fallbackName, fallbackScopes, secret) {
  const explicit = res?.item ?? res?.record ?? res?.tokenRecord ?? (res?.token && typeof res.token === 'object' ? res.token : null)
  if (explicit) return explicit
  if (!res?.id) return null
  return {
    id: res.id,
    name: res.name || fallbackName,
    prefix: res.prefix || (secret ? secret.slice(0, 14) : ''),
    scopes: res.scopes ?? res.scope ?? fallbackScopes,
    createdAt: res.createdAt ?? res.created ?? new Date().toISOString(),
    lastUsedAt: res.lastUsedAt ?? res.lastUsed ?? null,
    expiresAt: res.expiresAt ?? null,
  }
}

function CopyableField({ label, value, copied, onCopy, disabled }) {
  return (
    <div className="nutrition-row ai-connector-copy">
      <div>
        <Field label={label}>
          <TextField
            readOnly
            value={value}
            onFocus={e => e.target.select()}
          />
        </Field>
      </div>
      <Button type="button" size="sm" disabled={disabled} onClick={onCopy}>
        {copied ? t('Copied') : t('Copy')}
      </Button>
    </div>
  )
}

export default function AiConnectors() {
  useLang()
  const user = useStore(s => s.user)
  const server = useStore(s => s.sync?.server)

  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState(null)
  const [actionError, setActionError] = useState(null)

  const [tokenName, setTokenName] = useState('')
  const [scopes, setScopes] = useState('nutrition:read nutrition:write')
  const [expiresInDays, setExpiresInDays] = useState('')
  const [creating, setCreating] = useState(false)
  const [createdToken, setCreatedToken] = useState('')
  const [revokingId, setRevokingId] = useState(null)

  const [copiedKey, setCopiedKey] = useState('')
  const [copyMessage, setCopyMessage] = useState('')
  const [connectMessage, setConnectMessage] = useState('')

  const alive = useRef(true)
  const loadSeq = useRef(0)
  const copyTimer = useRef(null)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      if (copyTimer.current) clearTimeout(copyTimer.current)
    }
  }, [])

  const load = useCallback(async () => {
    if (DEMO || !user) return null
    const seq = ++loadSeq.current
    setLoading(true)
    setLoadError(null)
    try {
      const res = await api('/api/nutrition/ai-tokens')
      if (!alive.current || seq !== loadSeq.current) return null
      setData(res)
      return res
    } catch (error) {
      if (alive.current && seq === loadSeq.current) setLoadError(error)
      return null
    } finally {
      if (alive.current && seq === loadSeq.current) setLoading(false)
    }
  }, [user])

  useEffect(() => {
    if (DEMO || !user) {
      setData(null)
      setLoading(false)
      setLoadError(null)
      return
    }
    load()
  }, [user, load])

  const handleCopy = async (key, text) => {
    setCopyMessage('')
    setConnectMessage('')
    let ok = false
    try {
      ok = await copyText(text)
    } catch {
      ok = false
    }
    if (!alive.current) return false
    if (copyTimer.current) clearTimeout(copyTimer.current)
    if (ok) {
      setCopiedKey(key)
      copyTimer.current = setTimeout(() => {
        if (alive.current) setCopiedKey('')
      }, 2000)
    } else {
      setCopiedKey('')
      setCopyMessage(t('Copy manually from the field above.'))
    }
    return ok
  }

  const openExternal = url => {
    if (typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  }

  if (DEMO || !user) {
    return (
      <section className="card ai-connector-card">
        <div className="ai-connector-head">
          <span className="ai-connector-badge" aria-hidden="true"><Icon name="sparkles" /></span>
          <h2>{t('AI connectors')}</h2>
        </div>
        <p className="muted">
          {t('Connecting external AI assistants (Claude, Gemini, ChatGPT) requires signing into or pairing with a self-hosted openGym HTTPS server.')}
        </p>
      </section>
    )
  }

  const origin = (server || (typeof window !== 'undefined' ? window.location.origin : '')).replace(/\/$/, '')
  const mcpUrl = data?.mcpUrl || (origin ? `${origin}/api/nutrition/mcp` : '/api/nutrition/mcp')
  const openApiUrl = data?.openApiUrl || (origin ? `${origin}/api/nutrition/assistant/openapi.json` : '/api/nutrition/assistant/openapi.json')
  const oauthClientId = data?.oauthClientId || DEFAULT_OAUTH_CLIENT_ID
  const tokens = Array.isArray(data?.tokens) ? data.tokens : []
  const oauthGrants = Array.isArray(data?.oauthGrants) ? data.oauthGrants : []

  const issuePersonalToken = async ({ name, scopes: tokenScopes, expiresInDays: ttl }) => {
    const cleanName = String(name || '').trim()
    if (creating || !cleanName) return ''
    setCreating(true)
    setActionError(null)
    setCreatedToken('')
    try {
      const payload = { name: cleanName, scopes: tokenScopes }
      if (ttl) payload.expiresInDays = Number(ttl)
      const res = await api('/api/nutrition/ai-tokens', {
        method: 'POST',
        body: JSON.stringify(payload),
      })
      if (!alive.current) return ''
      const secret = extractCreatedSecret(res)
      if (secret) setCreatedToken(secret)
      setTokenName('')

      const record = extractCreatedRecord(res, cleanName, tokenScopes, secret)
      if (Array.isArray(res?.tokens)) {
        setData(prev => ({ ...(prev || {}), tokens: res.tokens }))
      } else if (record) {
        setData(prev => ({
          ...(prev || {}),
          tokens: [record, ...(prev?.tokens || []).filter(item => item.id !== record.id)],
        }))
      }
      try {
        const fresh = await api('/api/nutrition/ai-tokens')
        if (alive.current && fresh && (Array.isArray(fresh.tokens) || Array.isArray(fresh.oauthGrants))) {
          setData(fresh)
        }
      } catch {
        // Keep the revealed token and optimistic entry if background refresh fails.
      }
      return secret
    } catch (error) {
      if (alive.current) setActionError(error)
      return ''
    } finally {
      if (alive.current) setCreating(false)
    }
  }

  const handleCreate = async e => {
    e.preventDefault()
    await issuePersonalToken({ name: tokenName, scopes, expiresInDays })
  }

  const claudeConnectUrl = `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=${encodeURIComponent('openGym Nutrition')}&connectorUrl=${encodeURIComponent(mcpUrl)}`
  const geminiConnectUrl = 'https://gemini.google.com/apps'
  const chatGptEditorUrl = 'https://chatgpt.com/gpts/editor'
  const gptInstructions = t('You are connected to my openGym Nutrition journal. Use getNutritionDay and searchFoods to check my meals, macros, sugar, fiber, hydration, and goals, and use logDishes, updateDishEntry, deleteDishEntry, or logWater whenever I ask to record or edit food or water.')

  const handleConnectClaude = async () => {
    openExternal(claudeConnectUrl)
    await handleCopy('mcp', mcpUrl)
  }

  const handleConnectGemini = async () => {
    openExternal(geminiConnectUrl)
    await handleCopy('mcp', mcpUrl)
    if (alive.current) setConnectMessage(t('MCP URL copied. Paste it under Custom apps in Gemini.'))
  }

  const handleConnectChatGpt = async () => {
    openExternal(chatGptEditorUrl)
    await handleCopy('openapi', openApiUrl)
    if (!createdToken && !creating) {
      const secret = await issuePersonalToken({
        name: 'ChatGPT',
        scopes: 'nutrition:read nutrition:write',
        expiresInDays: '',
      })
      if (alive.current && secret) {
        setConnectMessage(t('OpenAPI URL copied and personal token generated below.'))
      }
    } else if (alive.current) {
      setConnectMessage(t('OpenAPI URL copied. Paste it into Actions → Import from URL in ChatGPT.'))
    }
  }

  const handleRevoke = async id => {
    if (revokingId || !id) return
    setRevokingId(id)
    setActionError(null)
    try {
      await api(`/api/nutrition/ai-tokens/${encodeURIComponent(id)}`, { method: 'DELETE' })
      if (!alive.current) return
      setData(prev => prev ? {
        ...prev,
        tokens: (prev.tokens || []).filter(item => item.id !== id),
        oauthGrants: (prev.oauthGrants || []).filter(item => item.id !== id),
      } : prev)
    } catch (error) {
      if (alive.current) setActionError(error)
    } finally {
      if (alive.current) setRevokingId(null)
    }
  }

  return (
    <>
      {loading && <p role="status">{t('Loading…')}</p>}
      {loadError && (
        <div className="nutrition-actions">
          <ErrorNotice error={loadError} />
          <Button type="button" size="sm" onClick={load}>{t('Retry')}</Button>
        </div>
      )}
      <ErrorNotice error={actionError} />
      {connectMessage && <p className="small" role="status">{connectMessage}</p>}
      {copyMessage && <p className="muted small" role="status">{copyMessage}</p>}

      <section className="card ai-connector-card">
        <div className="ai-connector-head">
          <span className="ai-connector-badge" aria-hidden="true"><Icon name="sparkles" /></span>
          <h2>{t('Claude & Google Gemini (MCP + OAuth 2.1)')}</h2>
        </div>
        <div className="nutrition-actions ai-connector-providers">
          <Button type="button" variant="primary" icon="link" className="ai-provider-pill" onClick={handleConnectClaude}>
            {t('Connect Claude')}
          </Button>
          <Button type="button" icon="sparkles" className="ai-provider-pill" onClick={handleConnectGemini}>
            {t('Connect Gemini')}
          </Button>
        </div>
        <CopyableField
          label="MCP server URL"
          value={mcpUrl}
          copied={copiedKey === 'mcp'}
          onCopy={() => handleCopy('mcp', mcpUrl)}
        />
        <CopyableField
          label="OAuth client ID (optional)"
          value={oauthClientId}
          copied={copiedKey === 'clientId'}
          onCopy={() => handleCopy('clientId', oauthClientId)}
        />
        <p className="muted small">
          {t('Claude: open Settings → Connectors → Add custom connector and paste the MCP server URL.')}
        </p>
        <p className="muted small">
          {t('Google Gemini: open Settings → Connected Apps → Custom apps and paste the MCP server URL.')}
        </p>
      </section>

      <section className="card ai-connector-card">
        <div className="ai-connector-head">
          <span className="ai-connector-badge" aria-hidden="true"><Icon name="link" /></span>
          <h2>{t('ChatGPT Plus (Custom GPT Actions)')}</h2>
        </div>
        <div className="nutrition-actions ai-connector-providers">
          <Button type="button" variant="primary" icon="link" className="ai-provider-pill" disabled={creating} onClick={handleConnectChatGpt}>
            {t('Connect ChatGPT')}
          </Button>
          <Button type="button" icon="copy" className="ai-provider-pill" onClick={() => handleCopy('gptPrompt', gptInstructions)}>
            {copiedKey === 'gptPrompt' ? t('Copied') : t('Copy GPT instructions')}
          </Button>
        </div>
        <CopyableField
          label="OpenAPI schema URL"
          value={openApiUrl}
          copied={copiedKey === 'openapi'}
          onCopy={() => handleCopy('openapi', openApiUrl)}
        />
        <p className="muted small">
          {t('In ChatGPT, create a GPT Action, import the schema from the URL above, choose Authentication: API Key / Bearer, and paste a personal access token generated below.')}
        </p>
      </section>

      <section className="card ai-connector-card">
        <div className="ai-connector-head">
          <span className="ai-connector-badge" aria-hidden="true"><Icon name="key" /></span>
          <h2>{t('Personal AI access tokens')}</h2>
        </div>
        <form onSubmit={handleCreate}>
          <Field label="Token name">
            <TextField
              value={tokenName}
              onChange={e => setTokenName(e.target.value)}
              placeholder={t('ChatGPT Nutrition')}
              maxLength={80}
              required
              disabled={creating}
            />
          </Field>
          <div className="nutrition-grid">
            <Select
              label="Permissions"
              value={scopes}
              onChange={setScopes}
              disabled={creating}
              options={[
                { value: 'nutrition:read nutrition:write', label: t('Read and write') },
                { value: 'nutrition:read', label: t('Read only') },
              ]}
            />
            <Select
              label="Expiration"
              value={expiresInDays}
              onChange={setExpiresInDays}
              disabled={creating}
              options={[
                { value: '', label: t('Never') },
                { value: '30', label: t('30 days') },
                { value: '90', label: t('90 days') },
                { value: '365', label: t('365 days') },
              ]}
            />
          </div>
          <div className="nutrition-actions">
            <Button variant="primary" type="submit" disabled={creating || !tokenName.trim()}>
              {creating ? t('Generating…') : t('Generate token')}
            </Button>
          </div>
        </form>

        {createdToken && (
          <div className="nutrition-quick-add ai-connector-secret" role="status" style={{ borderColor: 'var(--acc)' }}>
            <p><strong>{t('Copy this token now. It will not be shown again.')}</strong></p>
            <div className="nutrition-row">
              <div>
                <TextField
                  readOnly
                  value={createdToken}
                  aria-label={t('Generated access token')}
                  onFocus={e => e.target.select()}
                />
              </div>
              <Button type="button" size="sm" onClick={() => handleCopy('newToken', createdToken)}>
                {copiedKey === 'newToken' ? t('Copied') : t('Copy')}
              </Button>
            </div>
          </div>
        )}

        {tokens.length === 0 ? (
          !loading && <p className="muted small">{t('No personal access tokens yet.')}</p>
        ) : (
          <ul className="nutrition-list">
            {tokens.map(tok => {
              const createdText = formatWhen(tok.createdAt ?? tok.created)
              const lastUsedText = formatWhen(tok.lastUsedAt ?? tok.lastUsed)
              const expiresText = formatWhen(tok.expiresAt)
              const prefixText = tokenPrefixText(tok.prefix)
              return (
                <li key={tok.id}>
                  <div className="nutrition-row">
                    <div>
                      <strong>{tok.name}</strong>
                      {prefixText && <p className="muted small"><code>{prefixText}</code></p>}
                      <p className="muted small">
                        {scopeLabel(tok.scopes ?? tok.scope)}
                        {createdText ? ` · ${t('Created {0}', createdText)}` : ''}
                        {` · ${lastUsedText ? t('Last used: {0}', lastUsedText) : t('Never used')}`}
                        {expiresText ? ` · ${t('Expires {0}', expiresText)}` : ''}
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="danger"
                      disabled={revokingId === tok.id}
                      onClick={() => handleRevoke(tok.id)}
                    >
                      {revokingId === tok.id ? t('Revoking…') : t('Revoke')}
                    </Button>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </section>

      <section className="card ai-connector-card">
        <div className="ai-connector-head">
          <span className="ai-connector-badge" aria-hidden="true"><Icon name="shield" /></span>
          <h2>{t('Authorized AI apps (OAuth 2.1)')}</h2>
        </div>
        {oauthGrants.length === 0 ? (
          !loading && <p className="muted">{t('No OAuth apps connected yet.')}</p>
        ) : (
          <ul className="nutrition-list">
            {oauthGrants.map(grant => {
              const createdText = formatWhen(grant.createdAt ?? grant.created)
              const lastUsedText = formatWhen(grant.lastUsedAt ?? grant.lastUsed)
              return (
                <li key={grant.id}>
                  <div className="nutrition-row">
                    <div>
                      <strong>{grant.clientName || grant.name || grant.clientId || t('Connected app')}</strong>
                      <p className="muted small">
                        {scopeLabel(grant.scopes ?? grant.scope)}
                        {createdText ? ` · ${t('Created {0}', createdText)}` : ''}
                        {` · ${lastUsedText ? t('Last used: {0}', lastUsedText) : t('Never used')}`}
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="danger"
                      disabled={revokingId === grant.id}
                      onClick={() => handleRevoke(grant.id)}
                    >
                      {revokingId === grant.id ? t('Revoking…') : t('Revoke')}
                    </Button>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </>
  )
}
