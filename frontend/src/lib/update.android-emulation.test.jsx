// @vitest-environment happy-dom
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const NATIVE_BRIDGE_PATH = path.resolve(
  __dirname,
  '../../node_modules/@capacitor/android/capacitor/src/main/assets/native-bridge.js',
)

const APK_HASH = 'ba366f602dc37d0e27f1bd6ef34e7c9cc9eebfdcbb405391e7b255e3c6d8e926'
const APK_TOTAL_BYTES = 238_266_277

const PLUGIN_HEADERS = [
  {
    name: 'Install',
    methods: [
      { name: 'canInstall', rtype: 'promise' },
      { name: 'openInstallSettings', rtype: 'promise' },
      { name: 'hasCachedApk', rtype: 'promise' },
      { name: 'installApk', rtype: 'promise' },
    ],
  },
  {
    name: 'Filesystem',
    methods: [
      { name: 'downloadFile', rtype: 'promise' },
      { name: 'readFile', rtype: 'promise' },
      { name: 'deleteFile', rtype: 'promise' },
      { name: 'addListener' },
      { name: 'removeListener' },
    ],
  },
  {
    name: 'App',
    methods: [
      { name: 'addListener' },
      { name: 'removeListener' },
    ],
  },
]

describe('Android native-bridge in-app update end-to-end emulation', () => {
  const origAppVersion = globalThis.__APP_VERSION__
  const origFetch = globalThis.fetch

  let host
  let root
  let bridgeCalls
  let cacheFiles
  let unknownSourcesGranted
  let progressCallbacks
  let appStateCallbacks
  let progressSnapshots
  let unhandledRejections
  let onUnhandled

  beforeEach(async () => {
    vi.resetModules()
    vi.stubEnv('VITE_MOBILE', '1')
    vi.stubEnv('VITE_OPENGYM_PUBLIC_ANDROID', '1')
    vi.stubEnv('VITE_OPENGYM_PERSONAL_BETA', '0')
    globalThis.__APP_VERSION__ = '1.4.2+selfhosted-44226529554-1'

    bridgeCalls = []
    cacheFiles = new Map()
    unknownSourcesGranted = false
    progressCallbacks = []
    appStateCallbacks = []
    progressSnapshots = []
    unhandledRejections = []

    onUnhandled = err => {
      unhandledRejections.push(err?.message || String(err))
    }
    process.on('unhandledRejection', onUnhandled)

    globalThis.Capacitor = { PluginHeaders: PLUGIN_HEADERS }
    globalThis.androidBridge = {
      postMessage(raw) {
        const msg = JSON.parse(raw)
        bridgeCalls.push(msg)

        if (msg.pluginId === 'Filesystem' && msg.methodName === 'addListener') {
          if (msg.options?.eventName === 'progress') {
            progressCallbacks.push({ callbackId: msg.callbackId, methodName: 'addListener' })
          }
          return
        }
        if (msg.pluginId === 'Filesystem' && msg.methodName === 'removeListener') {
          progressCallbacks = progressCallbacks.filter(c => c.callbackId !== msg.options?.callbackId)
          return
        }
        if (msg.pluginId === 'App' && msg.methodName === 'addListener') {
          if (msg.options?.eventName === 'appStateChange') {
            appStateCallbacks.push({ callbackId: msg.callbackId, methodName: 'addListener' })
          }
          return
        }
        if (msg.pluginId === 'App' && msg.methodName === 'removeListener') {
          appStateCallbacks = appStateCallbacks.filter(c => c.callbackId !== msg.options?.callbackId)
          return
        }

        queueMicrotask(() => {
          const reply = (success, data, error) => {
            globalThis.Capacitor.fromNative({
              callbackId: msg.callbackId,
              pluginId: msg.pluginId,
              methodName: msg.methodName,
              success,
              data,
              error,
            })
          }

          if (msg.pluginId === 'Filesystem' && msg.methodName === 'deleteFile') {
            cacheFiles.delete(msg.options?.path)
            reply(true, {})
          } else if (msg.pluginId === 'Filesystem' && msg.methodName === 'downloadFile') {
            const p = msg.options?.path
            if (p === 'opengym-update.apk.sha256') {
              cacheFiles.set(p, `${APK_HASH}  opengym-selfhosted-debug.apk\n`)
              reply(true, { path: `/data/user/0/fr.solhren.opengym.selfhosted.debug/cache/${p}` })
            } else if (p === 'opengym-update.apk') {
              // Emit authentic FilesystemPlugin progress events before completing
              const half = Math.floor(APK_TOTAL_BYTES / 2)
              for (const cb of progressCallbacks) {
                globalThis.Capacitor.fromNative({
                  callbackId: cb.callbackId,
                  pluginId: 'Filesystem',
                  methodName: cb.methodName,
                  success: true,
                  save: true,
                  data: { url: msg.options.url, bytes: half, contentLength: APK_TOTAL_BYTES },
                })
                globalThis.Capacitor.fromNative({
                  callbackId: cb.callbackId,
                  pluginId: 'Filesystem',
                  methodName: cb.methodName,
                  success: true,
                  save: true,
                  data: { url: msg.options.url, bytes: APK_TOTAL_BYTES, contentLength: APK_TOTAL_BYTES },
                })
              }
              cacheFiles.set(p, { sha256: APK_HASH, size: APK_TOTAL_BYTES })
              reply(true, { path: `/data/user/0/fr.solhren.opengym.selfhosted.debug/cache/${p}` })
            } else {
              reply(false, null, { message: 'Unexpected path: ' + p })
            }
          } else if (msg.pluginId === 'Filesystem' && msg.methodName === 'readFile') {
            const content = cacheFiles.get(msg.options?.path)
            if (typeof content === 'string') reply(true, { data: content })
            else reply(false, null, { message: 'File does not exist' })
          } else if (msg.pluginId === 'Install' && msg.methodName === 'hasCachedApk') {
            const apk = cacheFiles.get(msg.options?.fileName)
            const cached = !!(apk && apk.sha256 === msg.options?.sha256)
            reply(true, { cached })
          } else if (msg.pluginId === 'Install' && msg.methodName === 'canInstall') {
            reply(true, { granted: unknownSourcesGranted })
          } else if (msg.pluginId === 'Install' && msg.methodName === 'openInstallSettings') {
            reply(true, { opened: true })
          } else if (msg.pluginId === 'Install' && msg.methodName === 'installApk') {
            const apk = cacheFiles.get(msg.options?.fileName)
            if (!apk || apk.sha256 !== msg.options?.sha256) {
              reply(false, null, { code: 'ERR_HASH_MISMATCH', message: 'SHA-256 mismatch' })
            } else if (!unknownSourcesGranted) {
              reply(false, null, {
                code: 'ERR_UNKNOWN_SOURCES',
                message: 'Unknown app installation permission is required',
              })
            } else {
              reply(true, {})
            }
          }
        })
      },
    }

    // Execute authentic Capacitor Android native-bridge.js onto window/globalThis
    const nativeBridgeSource = fs.readFileSync(NATIVE_BRIDGE_PATH, 'utf8')
    ;(0, eval)(nativeBridgeSource)

    // Mock GitHub releases API response matching live solhren/openGym
    globalThis.fetch = vi.fn(async url => {
      if (String(url).startsWith('https://api.github.com/repos/solhren/openGym/releases')) {
        return new Response(
          JSON.stringify([
            {
              tag_name: 'android-selfhosted-v1.4.3-b28',
              draft: false,
              prerelease: true,
              assets: [
                {
                  name: 'opengym-selfhosted-debug.apk',
                  browser_download_url:
                    'https://github.com/solhren/openGym/releases/download/android-selfhosted-v1.4.3-b28/opengym-selfhosted-debug.apk',
                },
                {
                  name: 'opengym-selfhosted-debug.apk.sha256',
                  browser_download_url:
                    'https://github.com/solhren/openGym/releases/download/android-selfhosted-v1.4.3-b28/opengym-selfhosted-debug.apk.sha256',
                },
              ],
            },
            {
              tag_name: 'android-selfhosted-v1.4.2-b27',
              draft: false,
              prerelease: true,
              assets: [
                {
                  name: 'opengym-selfhosted-debug.apk',
                  browser_download_url:
                    'https://github.com/solhren/openGym/releases/download/android-selfhosted-v1.4.2-b27/opengym-selfhosted-debug.apk',
                },
              ],
            },
            {
              tag_name: 'android-selfhosted-v1',
              draft: false,
              prerelease: true,
              assets: [
                {
                  name: 'opengym-selfhosted-debug.apk',
                  browser_download_url: 'https://github.com/solhren/openGym/releases/download/android-selfhosted-v1/opengym-selfhosted-debug.apk',
                },
              ],
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      throw new Error('Unexpected fetch URL: ' + url)
    })

    localStorage.clear()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(async () => {
    process.off('unhandledRejection', onUnhandled)
    if (root) {
      await act(async () => {
        root.unmount()
      })
    }
    host?.remove()
    delete globalThis.androidBridge
    delete globalThis.Capacitor
    globalThis.__APP_VERSION__ = origAppVersion
    globalThis.fetch = origFetch
    vi.unstubAllEnvs()
  })

  it('completes GitHub check -> sha256 -> APK download -> ERR_UNKNOWN_SOURCES -> resume install without deadlocking on Capacitor Proxy.then', async () => {
    const capCore = await import('@capacitor/core')
    expect(capCore.Capacitor.getPlatform()).toBe('android')
    expect(capCore.Capacitor.isNativePlatform()).toBe(true)

    const { setLang } = await import('./i18n.js')
    await setLang('en', false)

    const { checkForUpdate, resetUpdateCheck } = await import('./update.js')
    const { default: UpdatePrompt, resetPendingResumeListener, runInteractiveUpdate } = await import('../components/UpdatePrompt.jsx')
    const { default: Modals } = await import('../components/Modals.jsx')
    const { useUI } = await import('../store/useUI.js')

    resetUpdateCheck()
    resetPendingResumeListener()

    // Subscribe to Modal text snapshots while the progress sheet is rendered
    const unsubUi = useUI.subscribe(() => {
      progressSnapshots.push(host.textContent)
    })

    await act(async () => {
      root.render(
        <>
          <UpdatePrompt active />
          <Modals />
        </>,
      )
    })

    // 1) Launch auto-check detects v1.4.3 and renders the banner
    await act(async () => {
      for (let i = 0; i < 15; i += 1) await Promise.resolve()
    })
    expect(host.textContent).toContain('openGym v1.4.3 is available')

    // Also verify force check returns identical metadata with explicit channel URL
    const info = await checkForUpdate({ force: true })
    expect(info).toEqual({
      hasUpdate: true,
      latestVersion: '1.4.3',
      apkUrl:
        'https://github.com/solhren/openGym/releases/download/android-selfhosted-v1.4.3-b28/opengym-selfhosted-debug.apk',
      hashUrl:
        'https://github.com/solhren/openGym/releases/download/android-selfhosted-v1.4.3-b28/opengym-selfhosted-debug.apk.sha256',
    })

    // 2) Run full interactive update (would deadlock forever at getInstallPlugin() before the fix)
    let updateResult = null
    await act(async () => {
      const race = Promise.race([
        runInteractiveUpdate(info),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Update deadlocked')), 1500)),
      ])
      updateResult = await race
    })

    // Zero Proxy.then unhandled rejections!
    expect(unhandledRejections).toEqual([])

    // Progress events updated to 50% and 100%, then first-time unknown-sources prompt opened
    expect(updateResult.status).toBe('unknown-sources-denied')
    expect(host.textContent).toContain('Allow app installations')

    const downloadCallsBeforeResume = bridgeCalls.filter(
      c => c.pluginId === 'Filesystem' && c.methodName === 'downloadFile',
    )
    expect(downloadCallsBeforeResume.map(c => c.options.path)).toEqual([
      'opengym-update.apk.sha256',
      'opengym-update.apk',
    ])
    // Native Install.hasCachedApk and Install.installApk actually reached Android bridge!
    expect(bridgeCalls.some(c => c.pluginId === 'Install' && c.methodName === 'hasCachedApk')).toBe(true)
    expect(bridgeCalls.some(c => c.pluginId === 'Install' && c.methodName === 'installApk')).toBe(true)
    expect(progressSnapshots.length).toBeGreaterThan(0)

    // 3) User taps "Open Android settings", grants unknown sources, and returns to the app
    const appCallbacksBefore = appStateCallbacks.length
    const openSettingsBtn = [...host.querySelectorAll('button')].find(
      b => b.textContent.trim() === 'Open Android settings',
    )
    expect(openSettingsBtn).toBeTruthy()
    await act(async () => {
      openSettingsBtn.click()
      for (let i = 0; i < 15; i += 1) await Promise.resolve()
    })

    expect(bridgeCalls.some(c => c.pluginId === 'Install' && c.methodName === 'openInstallSettings')).toBe(true)
    expect(appStateCallbacks).toHaveLength(appCallbacksBefore + 1)

    unknownSourcesGranted = true
    await act(async () => {
      for (const cb of [...appStateCallbacks]) {
        globalThis.Capacitor.fromNative({
          callbackId: cb.callbackId,
          pluginId: 'App',
          methodName: cb.methodName,
          success: true,
          save: true,
          data: { isActive: true },
        })
      }
      for (let i = 0; i < 15; i += 1) await Promise.resolve()
    })
    expect(appStateCallbacks).toHaveLength(appCallbacksBefore)

    // 4) Install resumed directly from cache without re-downloading the 227 MB APK
    const apkDownloadsAfter = bridgeCalls.filter(
      c =>
        c.pluginId === 'Filesystem' &&
        c.methodName === 'downloadFile' &&
        c.options?.path === 'opengym-update.apk',
    )
    expect(apkDownloadsAfter).toHaveLength(1)
    expect(bridgeCalls.filter(c => c.pluginId === 'Install' && c.methodName === 'installApk')).toHaveLength(2)
    expect(unhandledRejections).toEqual([])

    unsubUi()
  })
})
