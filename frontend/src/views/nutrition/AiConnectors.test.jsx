// @vitest-environment happy-dom
import React, { act, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import AiConnectors from './AiConnectors.jsx'
import { NutritionScreen } from '../Nutrition.jsx'
import { setLang } from '../../lib/i18n.js'
import { backupFixture } from '../../lib/nutrition/backup.test-util.js'
import { createNutritionUISession } from '../../lib/nutrition/ui-session.js'
import { useStore } from '../../store/useStore.js'

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  copyText: vi.fn(async () => true),
}))

vi.mock('../../lib/api.js', async importOriginal => {
  const actual = await importOriginal()
  return {
    ...actual,
    api: (...args) => mocks.api(...args),
  }
})

vi.mock('../../lib/clipboard.js', () => ({
  copyText: (...args) => mocks.copyText(...args),
}))

globalThis.IS_REACT_ACT_ENVIRONMENT = true

let host, root, ui, initialStoreState

beforeEach(async () => {
  initialStoreState = {
    user: useStore.getState().user,
    sync: useStore.getState().sync,
  }
  await setLang('en', false)
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  mocks.api.mockReset()
  mocks.copyText.mockReset()
  mocks.copyText.mockResolvedValue(true)
})

afterEach(async () => {
  await act(async () => root.unmount())
  ui?.close()
  ui = null
  host.remove()
  useStore.setState(initialStoreState)
})

const wait = async predicate => {
  const deadline = Date.now() + 4000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('UI did not settle: ' + host.textContent)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  }
}

const buttons = (scope = host) => [...scope.querySelectorAll('button')]
const button = (text, scope = host) => {
  const found = buttons(scope).find(b => b.textContent.trim() === text)
  expect(found, `button "${text}"`).toBeTruthy()
  return found
}

function fieldIn(container, label) {
  const found = [...container.querySelectorAll('label')].find(l => l.querySelector('span')?.textContent === label)
  expect(found, `field "${label}"`).toBeTruthy()
  return found.querySelector('input, select')
}

async function setControlValue(el, value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value').set.call(el, value)
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
}

describe('AiConnectors', () => {
  test('renders signed-out / guest notice when user is null without calling API', async () => {
    useStore.setState({ user: null })

    await act(async () => root.render(<div className="nutrition"><AiConnectors /></div>))

    expect(host.textContent).toContain('AI connectors')
    expect(host.textContent).toContain('Connecting external AI assistants (Claude, Gemini, ChatGPT) requires signing into or pairing with a self-hosted openGym HTTPS server.')
    expect(mocks.api).not.toHaveBeenCalled()
  })

  test('loads endpoints, supports copy feedback, and handles load errors with retry', async () => {
    useStore.setState({
      user: { id: 'u1', name: 'Alex' },
      sync: { ...useStore.getState().sync, server: 'https://gym.example.com' },
    })

    mocks.api
      .mockRejectedValueOnce(new Error('HTTP 503'))
      .mockResolvedValueOnce({
        mcpUrl: 'https://gym.example.com/api/nutrition/mcp',
        openApiUrl: 'https://gym.example.com/api/nutrition/assistant/openapi.json',
        oauthClientId: 'opengym-nutrition-public',
        tokens: [],
        oauthGrants: [],
      })

    await act(async () => root.render(<div className="nutrition"><AiConnectors /></div>))
    await wait(() => !!host.querySelector('[role="alert"]'))

    // Fallback URLs are derived from sync.server even while load failed
    expect(fieldIn(host, 'MCP server URL').value).toBe('https://gym.example.com/api/nutrition/mcp')
    expect(fieldIn(host, 'OpenAPI schema URL').value).toBe('https://gym.example.com/api/nutrition/assistant/openapi.json')

    await act(async () => button('Retry').click())
    await wait(() => !host.querySelector('[role="alert"]'))

    expect(mocks.api).toHaveBeenNthCalledWith(1, '/api/nutrition/ai-tokens')
    expect(mocks.api).toHaveBeenNthCalledWith(2, '/api/nutrition/ai-tokens')
    expect(fieldIn(host, 'MCP server URL').value).toBe('https://gym.example.com/api/nutrition/mcp')
    expect(fieldIn(host, 'OAuth client ID (optional)').value).toBe('opengym-nutrition-public')
    expect(fieldIn(host, 'OpenAPI schema URL').value).toBe('https://gym.example.com/api/nutrition/assistant/openapi.json')
    expect(host.textContent).toContain('Settings → Connectors → Add custom connector')
    expect(host.textContent).toContain('Settings → Connected Apps → Custom apps')
    expect(host.textContent).toContain('No personal access tokens yet.')
    expect(host.textContent).toContain('No OAuth apps connected yet.')

    const mcpCard = [...host.querySelectorAll('section.card')].find(c => c.textContent.includes('Claude & Google Gemini'))
    const copyBtn = buttons(mcpCard).find(b => b.textContent.trim() === 'Copy')
    await act(async () => copyBtn.click())
    expect(mocks.copyText).toHaveBeenCalledWith('https://gym.example.com/api/nutrition/mcp')
    expect(copyBtn.textContent.trim()).toBe('Copied')
  })

  test('creates a personal token, reveals secret once, and revokes personal tokens and OAuth grants', async () => {
    useStore.setState({
      user: { id: 'u1', name: 'Alex' },
      sync: { ...useStore.getState().sync, server: 'https://gym.example.com' },
    })

    const state = {
      mcpUrl: 'https://gym.example.com/api/nutrition/mcp',
      openApiUrl: 'https://gym.example.com/api/nutrition/assistant/openapi.json',
      oauthClientId: 'opengym-nutrition-public',
      tokens: [
        {
          id: 'tok/existing',
          name: 'Old script',
          prefix: 'og_nutr_old',
          scopes: 'nutrition:read',
          createdAt: '2026-10-01T10:00:00Z',
          lastUsedAt: null,
        },
      ],
      oauthGrants: [
        {
          id: 'grant/claude',
          clientName: 'Claude',
          scopes: ['nutrition:read', 'nutrition:write'],
          createdAt: '2026-10-05T10:00:00Z',
          lastUsedAt: '2026-10-06T12:00:00Z',
        },
      ],
    }

    mocks.api.mockImplementation(async (path, opts = {}) => {
      if (path === '/api/nutrition/ai-tokens' && (!opts.method || opts.method === 'GET')) {
        return structuredClone(state)
      }
      if (path === '/api/nutrition/ai-tokens' && opts.method === 'POST') {
        const body = JSON.parse(opts.body)
        const created = {
          id: 'tok_new_1',
          name: body.name,
          prefix: 'og_nutr_1234',
          scopes: body.scopes,
          createdAt: '2026-12-08T21:00:00Z',
          lastUsedAt: null,
        }
        state.tokens = [created, ...state.tokens]
        return { token: 'og_nutr_1234_secret_value', item: created }
      }
      if (path.startsWith('/api/nutrition/ai-tokens/') && opts.method === 'DELETE') {
        const id = decodeURIComponent(path.slice('/api/nutrition/ai-tokens/'.length))
        state.tokens = state.tokens.filter(t => t.id !== id)
        state.oauthGrants = state.oauthGrants.filter(g => g.id !== id)
        return { ok: true }
      }
      throw new Error(`Unexpected api call: ${opts.method || 'GET'} ${path}`)
    })

    await act(async () => root.render(<div className="nutrition"><AiConnectors /></div>))
    await wait(() => host.textContent.includes('Old script'))

    expect(host.textContent).toContain('og_nutr_old…')
    expect(host.textContent).toContain('Read only')
    expect(host.textContent).toContain('Never used')
    expect(host.textContent).toContain('Claude')
    expect(host.textContent).toContain('Read and write')

    await setControlValue(fieldIn(host, 'Token name'), 'ChatGPT Nutrition')
    await setControlValue(fieldIn(host, 'Permissions'), 'nutrition:read')
    await setControlValue(fieldIn(host, 'Expiration'), '90')
    await act(async () => {
      host.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await wait(() => host.textContent.includes('Copy this token now. It will not be shown again.'))

    expect(mocks.api).toHaveBeenCalledWith('/api/nutrition/ai-tokens', {
      method: 'POST',
      body: JSON.stringify({ name: 'ChatGPT Nutrition', scopes: 'nutrition:read', expiresInDays: 90 }),
    })
    const revealedInput = host.querySelector('input[aria-label="Generated access token"]')
    expect(revealedInput?.value).toBe('og_nutr_1234_secret_value')
    expect(host.textContent).toContain('ChatGPT Nutrition')

    // Revoke the existing personal token (URL-encoded id)
    const oldTokenRow = [...host.querySelectorAll('li')].find(li => li.textContent.includes('Old script'))
    await act(async () => button('Revoke', oldTokenRow).click())
    await wait(() => !host.textContent.includes('Old script'))
    expect(mocks.api).toHaveBeenCalledWith('/api/nutrition/ai-tokens/tok%2Fexisting', { method: 'DELETE' })

    // Revoke the OAuth grant
    const grantRow = [...host.querySelectorAll('li')].find(li => li.textContent.includes('Claude'))
    await act(async () => button('Revoke', grantRow).click())
    await wait(() => host.textContent.includes('No OAuth apps connected yet.'))
    expect(mocks.api).toHaveBeenCalledWith('/api/nutrition/ai-tokens/grant%2Fclaude', { method: 'DELETE' })
  })

  test('navigates to ?view=connectors and via More menu in NutritionScreen', async () => {
    const f = await backupFixture()
    const session = f.session.value
    ui = createNutritionUISession({ store: f.store, session, getSession: () => f.session.value })
    await ui.inspect()

    useStore.setState({
      user: { id: 'u1', name: 'Alex' },
      sync: { ...useStore.getState().sync, server: 'https://gym.example.com' },
    })
    mocks.api.mockResolvedValue({
      mcpUrl: 'https://gym.example.com/api/nutrition/mcp',
      openApiUrl: 'https://gym.example.com/api/nutrition/assistant/openapi.json',
      oauthClientId: 'opengym-nutrition-public',
      tokens: [],
      oauthGrants: [],
    })

    function Harness() {
      const status = useSyncExternalStore(ui.subscribe, ui.getSnapshot)
      return <NutritionScreen service={ui} status={status} />
    }

    await act(async () => root.render(<MemoryRouter initialEntries={['/nutrition?view=connectors&date=2026-10-10']}><Harness /></MemoryRouter>))
    await wait(() => host.textContent.includes('Claude & Google Gemini (MCP + OAuth 2.1)'))
    expect(fieldIn(host, 'MCP server URL').value).toBe('https://gym.example.com/api/nutrition/mcp')
    expect(button('AI connectors').getAttribute('aria-current')).toBe('page')

    // Also verify switching away and back via the More menu
    await act(async () => button('Backup').click())
    await wait(() => host.textContent.includes('Nutrition backup'))
    await act(async () => button('AI connectors').click())
    await wait(() => host.textContent.includes('ChatGPT Plus (Custom GPT Actions)'))
  })

  test('quick-connect buttons open Claude, Gemini, ChatGPT and copy prompts/tokens', async () => {
    useStore.setState({
      user: { id: 'u1', name: 'Alex' },
      sync: { ...useStore.getState().sync, server: 'https://gym.example.com' },
    })

    const state = {
      mcpUrl: 'https://gym.example.com/api/nutrition/mcp',
      openApiUrl: 'https://gym.example.com/api/nutrition/assistant/openapi.json',
      oauthClientId: 'opengym-nutrition-public',
      tokens: [],
      oauthGrants: [],
    }

    mocks.api.mockImplementation(async (path, opts = {}) => {
      if (path === '/api/nutrition/ai-tokens' && (!opts.method || opts.method === 'GET')) {
        return structuredClone(state)
      }
      if (path === '/api/nutrition/ai-tokens' && opts.method === 'POST') {
        const body = JSON.parse(opts.body)
        const rec = {
          id: 'tok_auto',
          name: body.name,
          prefix: 'og_nutr_auto',
          scopes: body.scopes,
          createdAt: '2026-12-08T21:45:00Z',
          lastUsedAt: null,
        }
        state.tokens = [rec, ...state.tokens]
        return { token: 'og_nutr_auto_secret', record: rec }
      }
      throw new Error(`Unexpected api call: ${path}`)
    })

    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    try {
      await act(async () => root.render(<div className="nutrition"><AiConnectors /></div>))
      await wait(() => !host.textContent.includes('Loading…'))

      // Connect Claude pre-fills connector modal URL + copies MCP URL
      await act(async () => button('Connect Claude').click())
      expect(openSpy).toHaveBeenCalledWith(
        'https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=openGym%20Nutrition&connectorUrl=https%3A%2F%2Fgym.example.com%2Fapi%2Fnutrition%2Fmcp',
        '_blank',
        'noopener,noreferrer'
      )
      expect(mocks.copyText).toHaveBeenCalledWith('https://gym.example.com/api/nutrition/mcp')

      // Connect Gemini opens gemini.google.com/apps + copies MCP URL
      await act(async () => button('Connect Gemini').click())
      expect(openSpy).toHaveBeenCalledWith('https://gemini.google.com/apps', '_blank', 'noopener,noreferrer')
      expect(host.textContent).toContain('MCP URL copied. Paste it under Custom apps in Gemini.')

      // Connect ChatGPT opens gpts/editor, copies OpenAPI URL, and auto-generates token once
      await act(async () => button('Connect ChatGPT').click())
      await wait(() => host.textContent.includes('OpenAPI URL copied and personal token generated below.'))
      expect(openSpy).toHaveBeenCalledWith('https://chatgpt.com/gpts/editor', '_blank', 'noopener,noreferrer')
      expect(mocks.copyText).toHaveBeenCalledWith('https://gym.example.com/api/nutrition/assistant/openapi.json')
      expect(host.querySelector('input[aria-label="Generated access token"]')?.value).toBe('og_nutr_auto_secret')

      // Copy GPT instructions
      await act(async () => button('Copy GPT instructions').click())
      expect(mocks.copyText).toHaveBeenLastCalledWith(
        'You are connected to my openGym Nutrition journal. Use getNutritionDay and searchFoods to check my meals, macros, sugar, fiber, hydration, and goals, and use logDishes, updateDishEntry, deleteDishEntry, or logWater whenever I ask to record or edit food or water.'
      )
    } finally {
      openSpy.mockRestore()
    }
  })
})
