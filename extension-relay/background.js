/**
 * DSH AI Browser Relay — Chrome MV3 Service Worker (background.js)
 *
 * State A (Extension Toggle):
 *   - OFF: completely silent (no WS, no polling, immediate chrome.debugger.detach on all tabs).
 *   - ON: discover local DSH (registry 127.0.0.1:38520 -> cache -> 3000-4100 probe /ai-browser/health),
 *         connect persistent WS (?role=relay&instanceId=...), heartbeat, sync tabs & visibility.
 *   - On-demand attach ONLY when WATCHING or AI_BUSY; 20s grace auto-detach after stop.
 *
 * State B (Chrome Tab Visibility):
 *   - VISIBLE: window.state !== 'minimized' && tab.active === true (does NOT require window.focused!)
 *   - BG_TAB: window.state !== 'minimized' && !tab.active
 *   - MINIMIZED: window.state === 'minimized'
 *   - CLOSED: tab removed
 */

// The extension now talks ONLY to the standalone local Relay Hub Daemon on a
// single fixed loopback port. It never scans/binds to individual DSH ports.
const RELAY_HOST = '127.0.0.1'
const RELAY_PORT = 17380
const REGISTRY_URL = 'http://127.0.0.1:38520/instances' // legacy (unused)
const PROBE_PORT_START = 3000 // legacy (unused)
const PROBE_PORT_END = 4100 // legacy (unused)
const PROBE_CONCURRENCY = 6
const PROBE_TIMEOUT_MS = 500
const DETACH_GRACE_MS = 20000
const KEEPALIVE_ALARM = 'dsh-relay-keepalive'
const STORAGE_KEYS = ['enabled', 'instanceId', 'selectedPort', 'manualPort', 'registryTable']

let enabled = false
let instanceId = ''
let selectedPort = 0
let manualPort = 0
let discoveredInstances = [] // [{ port, instance, ok }] (legacy, unused)
// Online DSH instances reported by the relay daemon + the current default.
let dshInstances = [] // [{ dshInstanceId, displayName, isDefault }]
let defaultDshInstanceId = null
// Explicit per-window ownership: windowId -> dshInstanceId. Windows without an
// explicit entry follow the daemon's default online instance.
const windowOwners = new Map()
let ws = null
let wsPort = 0
let wsConnected = false
let reconnectTimer = null
let reconnectDelayMs = 1000
let syncTimer = null
let lastError = ''

// tabId -> { id, windowId, url, title, active, visibility, width, height }
const tabCache = new Map()
// tabId -> { quality, maxWidth, maxHeight }
const watchedTabs = new Map()
// tabId -> { attached: boolean, screencastActive: boolean, busyCount: number, detachTimer: any }
const debuggerState = new Map()

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function genInstanceId() {
  const bytes = new Uint8Array(2)
  crypto.getRandomValues(bytes)
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `chrome-${hex}`
}

function detectBrowserName() {
  const ua = String((typeof navigator !== 'undefined' && navigator.userAgent) || '')
  if (/Quark/i.test(ua)) return 'Quark'
  if (/Edg\//i.test(ua)) return 'Edge'
  if (/Brave/i.test(ua)) return 'Brave'
  if (/OPR\//i.test(ua)) return 'Opera'
  if (/Vivaldi/i.test(ua)) return 'Vivaldi'
  if (/Arc\//i.test(ua)) return 'Arc'
  if (/Chrome\//i.test(ua)) return 'Chrome'
  return 'Chrome'
}

function isRestrictedPageUrl(url) {
  const u = String(url || '')
  return /^https?:\/\/ntp\.msn\.(cn|com)\/edge\/ntp/i.test(u)
}

function isRelayableUrl(url) {
  const u = String(url || '')
  return u.startsWith('http://') || u.startsWith('https://') || u.startsWith('file://')
}

function setBadge() {
  try {
    if (!enabled) {
      chrome.action.setBadgeText({ text: '' })
      return
    }
    if (wsConnected) {
      chrome.action.setBadgeText({ text: 'ON' })
      chrome.action.setBadgeBackgroundColor({ color: '#10b981' })
    } else {
      chrome.action.setBadgeText({ text: '...' })
      chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' })
    }
  } catch {}
}

async function loadConfig() {
  const data = await chrome.storage.local.get(STORAGE_KEYS)
  enabled = data.enabled === true
  instanceId = typeof data.instanceId === 'string' && data.instanceId.trim() ? data.instanceId.trim() : genInstanceId()
  selectedPort = Number(data.selectedPort) || 0
  manualPort = Number(data.manualPort) || 0
  if (!data.instanceId) {
    await chrome.storage.local.set({ instanceId })
  }
}

function ownerForWindow(windowId) {
  return windowOwners.get(windowId) || defaultDshInstanceId
}
async function assignWindow(windowId, dshInstanceId) {
  if (windowId === undefined || windowId === null) return
  if (dshInstanceId) windowOwners.set(windowId, dshInstanceId)
  else windowOwners.delete(windowId)
  sendWs({ type: 'assign_window', windowId, dshInstanceId: dshInstanceId || '' })
}
// Drag a tab out of window A into a new window B: B inherits A's ownership.
const lastDetachedWindow = new Map() // tabId -> oldWindowId
function inheritWindowOwner(oldWindowId, newWindowId) {
  if (oldWindowId === undefined || newWindowId === undefined || oldWindowId === newWindowId) return
  if (windowOwners.has(newWindowId)) return
  const owner = windowOwners.get(oldWindowId)
  if (owner) {
    windowOwners.set(newWindowId, owner)
    sendWs({ type: 'assign_window', windowId: newWindowId, dshInstanceId: owner })
  }
}

function sendWs(payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false
  try {
    ws.send(JSON.stringify(payload))
    return true
  } catch {
    return false
  }
}

// ============================================================================
// Local DSH Instance Discovery (38520 registry -> cache -> 3000-4100 probe)
// ============================================================================

async function fetchWithTimeout(url, timeoutMs = 600) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' })
    return res
  } finally {
    clearTimeout(timer)
  }
}

async function probeDshPort(port, timeoutMs = PROBE_TIMEOUT_MS) {
  const p = Number(port)
  if (!Number.isInteger(p) || p < 1 || p > 65535) return null
  try {
    const res = await fetchWithTimeout(`http://127.0.0.1:${p}/ai-browser/health`, timeoutMs)
    if (!res.ok) return null
    const j = await res.json().catch(() => null)
    if (j && j.ok === true && j.service === 'dsh-ai-browser') {
      return { port: p, instance: `dsh:${p}`, ok: true }
    }
  } catch {}
  return null
}

async function discoverDshInstances({ forceScan = false } = {}) {
  const foundMap = new Map()
  const addFound = (item) => {
    if (item && item.port && !foundMap.has(item.port)) {
      foundMap.set(item.port, item)
    }
  }

  // 0. Manual port override
  if (manualPort > 0) {
    const r = await probeDshPort(manualPort, 800)
    if (r) addFound({ ...r, instance: `manual:${manualPort}` })
  }

  // 1. Registry 127.0.0.1:38520/instances
  try {
    const res = await fetchWithTimeout(REGISTRY_URL, 700)
    if (res.ok) {
      const data = await res.json().catch(() => null)
      const list = Array.isArray(data && data.instances) ? data.instances : (Array.isArray(data) ? data : [])
      const verified = []
      for (const item of list) {
        const p = Number(item && item.port)
        if (!p) continue
        const ok = await probeDshPort(p, 600)
        if (ok) {
          const entry = { port: p, instance: String(item.instance || `dsh:${p}`), ok: true }
          addFound(entry)
          verified.push(entry)
        }
      }
      if (verified.length > 0) {
        await chrome.storage.local.set({ registryTable: verified }).catch(() => {})
      }
    }
  } catch {}

  // 2. Cached ports (selectedPort & registryTable)
  const stored = await chrome.storage.local.get(['selectedPort', 'registryTable']).catch(() => ({}))
  const cachedPorts = new Set()
  if (stored.selectedPort) cachedPorts.add(Number(stored.selectedPort))
  if (Array.isArray(stored.registryTable)) {
    for (const row of stored.registryTable) {
      if (row && row.port) cachedPorts.add(Number(row.port))
    }
  }
  for (const p of cachedPorts) {
    if (foundMap.has(p)) continue
    const ok = await probeDshPort(p, 500)
    if (ok) addFound(ok)
  }

  // 3. Fallback scan 3000-4100 if nothing found or forceScan
  if (foundMap.size === 0 || forceScan) {
    // Check common DSH ports first for speed
    const priorityPorts = [4000, 3080, 3000, 3001, 3081, 4001]
    for (const p of priorityPorts) {
      if (foundMap.has(p)) continue
      const ok = await probeDshPort(p, 400)
      if (ok) addFound(ok)
    }
    if (foundMap.size === 0 || forceScan) {
      const ports = []
      for (let p = PROBE_PORT_START; p <= PROBE_PORT_END; p++) {
        if (!foundMap.has(p)) ports.push(p)
      }
      let cursor = 0
      const workers = Array.from({ length: PROBE_CONCURRENCY }, async () => {
        while (cursor < ports.length) {
          if (!enabled) return
          const p = ports[cursor++]
          const ok = await probeDshPort(p, PROBE_TIMEOUT_MS)
          if (ok) {
            addFound(ok)
            if (!forceScan) return
          }
        }
      })
      await Promise.all(workers)
    }
  }

  discoveredInstances = Array.from(foundMap.values()).sort((a, b) => a.port - b.port)
  if (discoveredInstances.length > 0) {
    await chrome.storage.local.set({ registryTable: discoveredInstances }).catch(() => {})
  }
  return discoveredInstances
}

function pickTargetPort() {
  if (manualPort > 0) return manualPort
  if (selectedPort > 0 && discoveredInstances.some((x) => x.port === selectedPort)) return selectedPort
  if (discoveredInstances.length > 0) return discoveredInstances[0].port
  return selectedPort || 0
}

// ============================================================================
// State B: Chrome Tab Visibility Snapshot & Event Sync
// ============================================================================

async function collectTabsSnapshot() {
  const wins = await chrome.windows.getAll({ populate: true }).catch(() => [])
  const out = []
  for (const win of wins) {
    if (!win || !Array.isArray(win.tabs)) continue
    const isMinimized = win.state === 'minimized'
    for (const t of win.tabs) {
      if (!t || typeof t.id !== 'number') continue
      if (!isRelayableUrl(t.url)) continue
      // VISIBLE does NOT require window.focused (supports side-by-side / dual monitor!)
      const visibility = isMinimized ? 'MINIMIZED' : (isRestrictedPageUrl(t.url) ? 'RESTRICTED' : (t.active ? 'VISIBLE' : 'BG_TAB'))
      out.push({
        tabId: t.id,
        windowId: win.id,
        url: String(t.url || ''),
        title: String(t.title || ''),
        active: !!t.active,
        visibility,
        muted: !!(t.mutedInfo && t.mutedInfo.muted),
        width: Math.round(Number(t.width) || 1280),
        height: Math.round(Number(t.height) || 800)
      })
    }
  }
  return out
}

async function refreshTabsAndDiff({ fullSync = false } = {}) {
  if (!enabled) return
  const tabs = await collectTabsSnapshot()
  const nextMap = new Map()
  for (const t of tabs) nextMap.set(t.tabId, t)

  if (fullSync || !wsConnected) {
    tabCache.clear()
    for (const [id, t] of nextMap) tabCache.set(id, t)
    if (wsConnected) {
      sendWs({ type: 'tabs_sync', instanceId, tabs })
    }
    await reconcileAllWatchedTabs()
    return
  }

  // Detect closed tabs
  for (const [oldId] of Array.from(tabCache.entries())) {
    if (!nextMap.has(oldId)) {
      tabCache.delete(oldId)
      watchedTabs.delete(oldId)
      await detachTabImmediately(oldId)
      sendWs({ type: 'tab_closed', instanceId, tabId: oldId })
    }
  }

  let hasNewTabs = false
  for (const [tabId, next] of nextMap.entries()) {
    const prev = tabCache.get(tabId)
    tabCache.set(tabId, next)
    if (!prev) {
      hasNewTabs = true
      continue
    }
    if (prev.visibility !== next.visibility) {
      if (next.visibility !== 'VISIBLE') await interruptMouse(tabId)
      sendWs({
        type: 'tab_visibility',
        instanceId,
        tabId,
        visibility: next.visibility,
        muted: !!next.muted,
        url: next.url,
        title: next.title,
        width: next.width,
        height: next.height
      })
      await reconcileTabWatch(tabId)
    } else if (prev.url !== next.url || prev.title !== next.title || prev.width !== next.width || prev.height !== next.height || prev.muted !== next.muted) {
      sendWs({
        type: 'tab_updated',
        instanceId,
        tabId,
        muted: !!next.muted,
        url: next.url,
        title: next.title,
        width: next.width,
        height: next.height
      })
    }
  }

  if (hasNewTabs) {
    sendWs({ type: 'tabs_sync', instanceId, tabs })
  }
}

function scheduleTabRefresh() {
  if (!enabled || !wsConnected) return
  if (syncTimer) clearTimeout(syncTimer)
  syncTimer = setTimeout(() => {
    syncTimer = null
    refreshTabsAndDiff({ fullSync: false }).catch(() => {})
  }, 60)
}

// ============================================================================
// On-Demand Debugger Attach, Screencast & 20s Grace Auto-Detach
// ============================================================================

function getDbg(tabId) {
  let d = debuggerState.get(tabId)
  if (!d) {
    d = { attached: false, screencastActive: false, busyCount: 0, detachTimer: null }
    debuggerState.set(tabId, d)
  }
  return d
}

function clearDetachTimer(d) {
  if (d && d.detachTimer) {
    clearTimeout(d.detachTimer)
    d.detachTimer = null
  }
}

function scheduleGraceDetach(tabId) {
  const d = debuggerState.get(tabId)
  if (!d || !d.attached) return
  clearDetachTimer(d)
  d.detachTimer = setTimeout(() => {
    d.detachTimer = null
    const cur = debuggerState.get(tabId)
    if (!cur || !cur.attached) return
    const tab = tabCache.get(tabId)
    const shouldStream = !!(enabled && wsConnected && watchedTabs.has(tabId) && tab && tab.visibility === 'VISIBLE')
    if (!shouldStream && cur.busyCount <= 0) {
      detachTabImmediately(tabId).catch(() => {})
    }
  }, DETACH_GRACE_MS)
}

async function ensureAttached(tabId) {
  if (!enabled) throw new Error('Extension relay is disabled')
  const d = getDbg(tabId)
  clearDetachTimer(d)
  if (d.attached) return d
  await new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, '1.3', () => {
      const err = chrome.runtime.lastError
      if (err) {
        if (/already attached/i.test(err.message || '')) {
          resolve()
        } else {
          reject(new Error(err.message || 'chrome.debugger.attach failed'))
        }
      } else {
        resolve()
      }
    })
  })
  d.attached = true
  d.attachedAt = Date.now()
  return d
}

function cdpSend(tabId, method, params = {}) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params, (result) => {
      const err = chrome.runtime.lastError
      if (err) reject(new Error(err.message || `CDP ${method} failed`))
      else resolve(result)
    })
  })
}

async function stopScreencastIfRunning(tabId) {
  const d = debuggerState.get(tabId)
  if (!d || !d.attached || !d.screencastActive) return
  d.screencastActive = false
  await cdpSend(tabId, 'Page.stopScreencast', {}).catch(() => {})
}

async function detachTabImmediately(tabId) {
  const d = debuggerState.get(tabId)
  if (!d) return
  clearDetachTimer(d)
  await interruptMouse(tabId)
  if (d.screencastActive) {
    d.screencastActive = false
    await cdpSend(tabId, 'Page.stopScreencast', {}).catch(() => {})
  }
  if (d.attached) {
    d.attached = false
    await new Promise((resolve) => {
      chrome.debugger.detach({ tabId }, () => resolve())
    })
  }
  debuggerState.delete(tabId)
}

async function detachAllTabs() {
  const ids = Array.from(debuggerState.keys())
  for (const id of ids) {
    await detachTabImmediately(id).catch(() => {})
  }
}

function stopFallbackCaptureTimer(tabId) {
  const d = debuggerState.get(tabId)
  if (!d) return
  if (d.screencastFallbackCheckTimer) {
    clearTimeout(d.screencastFallbackCheckTimer)
    d.screencastFallbackCheckTimer = null
  }
  if (d.fallbackCaptureTimer) {
    clearInterval(d.fallbackCaptureTimer)
    d.fallbackCaptureTimer = null
  }
}

async function pushOneCaptureFrame(tabId, quality = 80) {
  if (!enabled || !wsConnected) return
  const curTab = tabCache.get(tabId)
  if (!curTab || curTab.visibility !== 'VISIBLE' || !watchedTabs.has(tabId)) return
  const cap = await cdpSend(tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: Number(quality) || 80 }).catch(() => null)
  if (!cap || !cap.data || !enabled || !wsConnected) return
  const tabAfter = tabCache.get(tabId)
  if (!tabAfter || tabAfter.visibility !== 'VISIBLE' || !watchedTabs.has(tabId)) return
  sendWs({
    type: 'frame',
    instanceId,
    tabId,
    data: cap.data,
    meta: {
      width: tabAfter.width || 1280,
      height: tabAfter.height || 800,
      timestamp: Date.now() / 1000
    }
  })
}

function startFallbackCaptureLoop(tabId, quality = 80) {
  const d = getDbg(tabId)
  if (d.fallbackCaptureTimer) return
  let inFlight = false
  d.fallbackCaptureTimer = setInterval(() => {
    if (!enabled || !wsConnected || !watchedTabs.has(tabId)) {
      stopFallbackCaptureTimer(tabId)
      return
    }
    const curTab = tabCache.get(tabId)
    if (!curTab || curTab.visibility !== 'VISIBLE') {
      stopFallbackCaptureTimer(tabId)
      return
    }
    if (inFlight) return
    inFlight = true
    pushOneCaptureFrame(tabId, quality).finally(() => { inFlight = false })
  }, 250)
}

async function reconcileTabWatch(tabId, { forceFrame = false } = {}) {
  const watchOpts = watchedTabs.get(tabId)
  const tab = tabCache.get(tabId)
  const shouldStream = !!(enabled && wsConnected && watchOpts && tab && tab.visibility === 'VISIBLE')
  const d = debuggerState.get(tabId)

  if (!shouldStream) {
    stopFallbackCaptureTimer(tabId)
    if (d && d.screencastActive) {
      await stopScreencastIfRunning(tabId)
    }
    if (d && d.attached && d.busyCount <= 0) {
      scheduleGraceDetach(tabId)
    }
    return
  }

  const q = Number(watchOpts.quality) || 80
  try {
    const attached = await ensureAttached(tabId)
    if (attached.screencastActive) {
      if (forceFrame) pushOneCaptureFrame(tabId, q).catch(() => {})
      return
    }
    await cdpSend(tabId, 'Page.enable', {}).catch(() => {})
    attached.gotScreencastFrame = false
    stopFallbackCaptureTimer(tabId)
    try {
      await cdpSend(tabId, 'Page.startScreencast', {
        format: 'jpeg',
        quality: q,
        maxWidth: Number(watchOpts.maxWidth) || 1920,
        maxHeight: Number(watchOpts.maxHeight) || 1200,
        everyNthFrame: 1
      })
      attached.screencastActive = true
      attached.screencastFallbackCheckTimer = setTimeout(() => {
        attached.screencastFallbackCheckTimer = null
        if (!enabled || !wsConnected || !watchedTabs.has(tabId)) return
        if (!attached.gotScreencastFrame) {
          startFallbackCaptureLoop(tabId, q)
        }
      }, 1500)
    } catch (scErr) {
      lastError = String(scErr && scErr.message || scErr)
      attached.screencastActive = true
      startFallbackCaptureLoop(tabId, q)
    }
    // Push one immediate initial frame so static pages render right away on open / reconnect
    pushOneCaptureFrame(tabId, q).catch(() => {})
  } catch (err) {
    lastError = String(err && err.message || err)
  }
}

async function reconcileAllWatchedTabs() {
  const allIds = new Set([...watchedTabs.keys(), ...debuggerState.keys()])
  for (const tabId of allIds) {
    await reconcileTabWatch(tabId)
  }
}

const captureBindingHandlers = new Map()

function arrayBufferToBase64(ab) {
  const bytes = new Uint8Array(ab)
  const chunkSize = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

async function fetchResourceForCapture(url, maxBytes) {
  const rawUrl = String(url || '').trim()
  if (!/^https?:\/\//i.test(rawUrl)) {
    return { ok: false, error: 'unsupported protocol' }
  }
  const limit = Math.min(Math.max(1, Number(maxBytes) || (16 * 1024 * 1024)), 16 * 1024 * 1024)
  const ctrl = new AbortController()
  const timer = setTimeout(() => { try { ctrl.abort() } catch {} }, 15000)
  try {
    const res = await fetch(rawUrl, {
      credentials: 'include',
      redirect: 'follow',
      signal: ctrl.signal
    })
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}`, httpStatus: res.status }
    }
    const cl = Number(res.headers.get('content-length') || 0)
    if (cl > limit) {
      return { ok: false, error: `response too large (${cl} > ${limit})` }
    }
    const buf = await res.arrayBuffer()
    if (buf.byteLength > limit) {
      return { ok: false, error: `response too large (${buf.byteLength} > ${limit})` }
    }
    const mime = String(res.headers.get('content-type') || '').split(';')[0].trim() || 'application/octet-stream'
    return {
      ok: true,
      base64: arrayBufferToBase64(buf),
      mime,
      bytes: buf.byteLength,
      via: 'background'
    }
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) }
  } finally {
    clearTimeout(timer)
  }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source && source.tabId
  if (typeof tabId !== 'number') return
  if (method === 'Runtime.bindingCalled' && params && params.name === '__dshRelayCaptureFetch') {
    const handler = captureBindingHandlers.get(tabId)
    if (handler) {
      try { handler(params.payload) } catch {}
    }
    return
  }
  if (!enabled || !wsConnected) return
  if (method === 'Page.screencastFrame' && params && params.data) {
    const d = debuggerState.get(tabId)
    if (d) {
      d.gotScreencastFrame = true
      stopFallbackCaptureTimer(tabId)
    }
    if (params.sessionId != null) {
      cdpSend(tabId, 'Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {})
    }
    const tab = tabCache.get(tabId)
    if (!tab || tab.visibility !== 'VISIBLE' || !watchedTabs.has(tabId)) {
      stopScreencastIfRunning(tabId).catch(() => {})
      return
    }
    const meta = params.metadata || {}
    sendWs({
      type: 'frame',
      instanceId,
      tabId,
      data: params.data,
      meta: {
        width: Number(meta.deviceWidth) || tab.width || 1280,
        height: Number(meta.deviceHeight) || tab.height || 800,
        timestamp: Number(meta.timestamp) || Date.now() / 1000
      }
    })
  }
})

chrome.debugger.onDetach.addListener((source) => {
  const tabId = source && source.tabId
  if (typeof tabId !== 'number') return
  captureBindingHandlers.delete(tabId)
  const d = debuggerState.get(tabId)
  if (d) {
    // The debugger is already gone. Invalidate any in-flight sequence.
    d.mouse = null
    clearDetachTimer(d)
    d.attached = false
    d.screencastActive = false
    debuggerState.delete(tabId)
  }
})

// ============================================================================
// CDP RPC Execution (snapshot, act, screenshot, input, pick, navigate, activate_tab)
// ============================================================================

async function evalInTab(tabId, expression) {
  await cdpSend(tabId, 'Runtime.enable', {}).catch(() => {})
  const res = await cdpSend(tabId, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true
  })
  if (res && res.exceptionDetails) {
    const desc = (res.exceptionDetails.exception && res.exceptionDetails.exception.description)
      || res.exceptionDetails.text
      || 'Evaluation failed'
    throw new Error(desc)
  }
  return res && res.result ? res.result.value : undefined
}

function emitAiCursor(tabId, payload) {
  if (!payload || !Number.isFinite(Number(payload.x)) || !Number.isFinite(Number(payload.y))) return
  sendWs({
    type: 'ai-cursor',
    instanceId,
    tabId,
    x: Math.round(Number(payload.x)),
    y: Math.round(Number(payload.y)),
    action: String(payload.action || ''),
    label: String(payload.label || ''),
    ripple: !!payload.ripple
  })
}

const MOUSE_MASK = { left: 1, right: 2, middle: 4 }
// Quark's debugger banner animates on attach, producing native buttons=0
// mousemoves at the desktop cursor. Let it settle before resolving the start.
const MOUSE_ATTACH_SETTLE_MS = 500

// Serialized into the page. Do not scroll between resolving drag endpoints.
function mousePointInPage({ selector, text, exact, role, name }) {
  const norm = s => String(s || '').trim().replace(/\s+/g, ' ')
  const implicit = { button: 'button', 'a[href]': 'link', 'input[type=range]': 'slider',
    'input[type=checkbox]': 'checkbox', 'input[type=radio]': 'radio',
    'input:not([type]),input[type=text],textarea': 'textbox', select: 'combobox' }
  let best, area = Infinity
  for (const el of document.querySelectorAll(selector || '*')) {
    if (!selector && role) {
      const actual = el.getAttribute('role') || Object.entries(implicit).find(([sel]) => el.matches(sel))?.[1]
      if (actual !== role) continue
      const label = el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.innerText || el.value
      if (name && !norm(label).toLowerCase().includes(norm(name).toLowerCase())) continue
    }
    if (text) {
      const value = norm(el.textContent)
      if (exact ? value !== norm(text) : !value.toLowerCase().includes(norm(text).toLowerCase())) continue
    }
    const r = el.getBoundingClientRect()
    if (!r.width || !r.height || getComputedStyle(el).visibility !== 'visible') continue
    if (r.width * r.height <= area) {
      best = { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      area = r.width * r.height
    }
    if (selector || role) break
  }
  return best
}

async function mousePoint(tabId, step, x, y, origin) {
  if (step.selector || step.role || step.text) {
    const point = await evalInTab(tabId, '(' + mousePointInPage.toString() + ')(' + JSON.stringify(step) + ')')
    if (!point) throw new Error('Visible element not found for ' + step.action)
    return point
  }
  if (origin && x === undefined && y === undefined && (step.dx !== undefined || step.dy !== undefined)) {
    x = origin.x + (step.dx ?? 0)
    y = origin.y + (step.dy ?? 0)
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(step.action + ' requires a locator or finite coordinates')
  return { x, y }
}

function pointerSteps(step) {
  const drag = step.action === 'drag'
  if (step.steps === undefined) return drag ? 12 : 8
  if (!Number.isFinite(step.steps)) throw new Error('steps must be a finite number')
  return Math.max(drag ? 2 : 1, Math.min(drag ? 60 : 50, Math.round(step.steps)))
}

async function moveMouse(tabId, d, mouse, target, count = 1, action = 'mousemove') {
  const { x, y } = mouse
  for (let i = 1; i <= count; i++) {
    if (d.mouse !== mouse) throw new Error('Mouse action interrupted')
    const point = i === count ? target : {
      x: x + (target.x - x) * i / count, y: y + (target.y - y) * i / count
    }
    await cdpSend(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: point.x, y: point.y, button: mouse.button || 'none', buttons: MOUSE_MASK[mouse.button] || 0
    })
    mouse.x = point.x
    mouse.y = point.y
    if (mouse.button && i < count && d.mouse === mouse) {
      emitAiCursor(tabId, { ...point, action, label: 'browser_act · 拖动中' })
    }
  }
  if (d.mouse !== mouse) throw new Error('Mouse action interrupted')
}

async function pressMouse(tabId, mouse, button, keepPressed) {
  if (typeof button !== 'string' || !Object.hasOwn(MOUSE_MASK, button)) throw new Error('Invalid mouse button')
  mouse.button = button
  mouse.keepPressed = keepPressed
  await cdpSend(tabId, 'Input.dispatchMouseEvent', {
    type: 'mousePressed', x: mouse.x, y: mouse.y, button, buttons: MOUSE_MASK[button], clickCount: 1
  })
}

async function releaseMouse(tabId, mouse, button = mouse.button) {
  if (!button) return
  await cdpSend(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: mouse.x, y: mouse.y, button, buttons: 0, clickCount: 1
  })
  mouse.button = null
  mouse.keepPressed = false
  return button
}

async function interruptMouse(tabId) {
  const d = debuggerState.get(tabId)
  if (!d?.mouse) return
  const mouse = d.mouse
  d.mouse = null
  await releaseMouse(tabId, mouse).catch(() => {})
}

async function mouseAction(tabId, d, mouse, step) {
  const { action, toSelector, toX, toY } = step
  const button = step.button ?? mouse.button ?? 'left'
  if (typeof button !== 'string' || !Object.hasOwn(MOUSE_MASK, button)) throw new Error('Invalid mouse button')
  if (mouse.button && (action === 'drag' || action === 'mousedown' || mouse.button !== button)) {
    throw new Error('Mouse button already held: ' + mouse.button)
  }
  for (const key of ['x', 'y', 'fromX', 'fromY', 'toX', 'toY', 'dx', 'dy']) {
    if (step[key] !== undefined && !Number.isFinite(step[key])) throw new Error(key + ' must be a finite number')
  }
  const point = () => ({ x: Math.round(mouse.x), y: Math.round(mouse.y) })
  const cursor = (label, ripple = false) => emitAiCursor(tabId, { ...point(), action, label: 'browser_act · ' + label, ripple })
  if (action === 'drag' || action === 'mousedown') {
    const remaining = MOUSE_ATTACH_SETTLE_MS - (Date.now() - d.attachedAt)
    if (remaining > 0) await sleep(remaining)
    const from = await mousePoint(tabId, step, step.fromX ?? step.x, step.fromY ?? step.y)
    const to = action === 'drag' && await mousePoint(tabId, { action, selector: toSelector, dx: step.dx, dy: step.dy }, toX, toY, from)
    const count = to && pointerSteps(step)
    await moveMouse(tabId, d, mouse, from)
    cursor(to ? '拖拽起点' : '按住鼠标', true)
    await pressMouse(tabId, mouse, button, !to && step.keepPressed === true)
    if (!to) return { button, ...point() }
    const start = point()
    await moveMouse(tabId, d, mouse, to, count, action)
    await releaseMouse(tabId, mouse)
    cursor('拖拽完成')
    return { from: start, to: point(), ...point(), button }
  }
  const x = toX ?? step.x, y = toY ?? step.y
  if (action === 'mousemove' || step.selector || step.role || step.text || x !== undefined || y !== undefined) {
    const target = await mousePoint(tabId, step, x, y, mouse)
    await moveMouse(tabId, d, mouse, target, action === 'mousemove' ? pointerSteps(step) : 1)
  }
  if (action === 'mouseup') {
    await releaseMouse(tabId, mouse, button)
    cursor('松开鼠标')
    return { button, ...point() }
  }
  cursor(mouse.button ? '拖动中' : '移动鼠标')
  return point()
}

// Serialized into the page. Only the provided selector or the element under the pointer is targeted.
function scrollInPage({ selector, x, y, dx, dy, wheel }) {
  const px = x ?? Math.floor(innerWidth / 2)
  const py = y ?? Math.floor(innerHeight / 2)
  let el = selector ? document.querySelector(selector) : document.elementFromPoint(px, py)
  if (!el) throw new Error(selector ? 'Scroll selector not found' : 'Scroll point outside viewport')
  if (!selector) {
    if (wheel || el.tagName === 'IFRAME' || el.tagName === 'CANVAS') return { wheel: true, x: px, y: py }
    const canMove = (pos, max, delta) => delta < 0 ? pos > 0 : delta > 0 && pos < max - 0.5
    while (el && el !== document.scrollingElement) {
      const style = getComputedStyle(el)
      if ((/auto|scroll/.test(style.overflowY) && canMove(el.scrollTop, el.scrollHeight - el.clientHeight, dy)) ||
          (/auto|scroll/.test(style.overflowX) && canMove(el.scrollLeft, el.scrollWidth - el.clientWidth, dx))) break
      el = el.parentElement
    }
    el ||= document.scrollingElement
  }
  const left = el.scrollLeft, top = el.scrollTop
  el.scrollBy({ left: dx, top: dy, behavior: 'instant' })
  const movedX = el.scrollLeft - left, movedY = el.scrollTop - top
  return { via: 'dom', movedX, movedY, moved: !!(movedX || movedY), x: px, y: py }
}

async function scrollExternal(tabId, step) {
  const dx = Number(step.dx) || 0
  const dy = step.dy == null ? (dx ? 0 : 400) : Number(step.dy) || 0
  const point = { wheel: step.wheel === true, selector: step.selector, x: step.x, y: step.y, dx, dy }
  const ms = Math.min(10000, Math.max(300, Number(step.timeoutMs) || 3000))
  let timer, expired = false
  const run = async () => {
    const reply = await cdpSend(tabId, 'Runtime.evaluate', {
      expression: '(' + scrollInPage.toString() + ')(' + JSON.stringify(point) + ')',
      returnByValue: true
    })
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text)
    const res = reply.result.value
    if (expired) return
    emitAiCursor(tabId, { x: res.x, y: res.y, action: 'scroll', label: 'browser_act · 滚动', ripple: false })
    if (!res.wheel) return res
    await cdpSend(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel', x: res.x, y: res.y, deltaX: dx, deltaY: dy
    })
    return { via: 'wheel', x: res.x, y: res.y, moved: null }
  }
  try {
    return await Promise.race([run(), new Promise((_, reject) => {
      timer = setTimeout(() => {
        expired = true
        reject(new Error('External scroll timed out after ' + ms + 'ms; outcome unknown. Check browser_snapshot before retrying.'))
      }, ms)
    })])
  } finally { clearTimeout(timer) }
}

async function execRpcCommand(tabId, method, params = {}) {
  if (method === 'create_tab') {
    const rawUrl = String(params.url || '').trim()
    if (!rawUrl) throw new Error('url is required')
    const fullUrl = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawUrl) ? rawUrl : `https://${rawUrl}`
    const created = await chrome.tabs.create({ url: fullUrl, active: params.active !== false })
    if (!created || typeof created.id !== 'number') {
      throw new Error('Failed to create browser tab')
    }
    await refreshTabsAndDiff({ fullSync: false }).catch(() => {})
    const win = typeof created.windowId === 'number'
      ? await chrome.windows.get(created.windowId).catch(() => null)
      : null
    const isMin = !!(win && win.state === 'minimized')
    const resolvedUrl = String(created.pendingUrl || created.url || fullUrl)
    const visibility = isMin
      ? 'MINIMIZED'
      : (isRestrictedPageUrl(resolvedUrl) ? 'RESTRICTED' : (created.active ? 'VISIBLE' : 'BG_TAB'))
    return {
      ok: true,
      tabId: created.id,
      windowId: created.windowId,
      url: resolvedUrl,
      title: String(created.title || ''),
      visibility
    }
  }

  if (method === 'activate_tab') {
    const tab = await chrome.tabs.get(tabId).catch(() => null)
    if (!tab) return { ok: false, errorCode: 'TAB_CLOSED', message: '标签页不存在或已关闭' }
    await chrome.tabs.update(tabId, { active: true })
    if (params.focusWindow !== false && typeof tab.windowId === 'number') {
      const win = await chrome.windows.get(tab.windowId).catch(() => null)
      if (win && win.state === 'minimized') {
        await chrome.windows.update(tab.windowId, { state: 'normal', focused: true }).catch(() => {})
      }
    }
    await refreshTabsAndDiff({ fullSync: false })
    return { ok: true, tabId }
  }

  if (method === 'detach') {
    watchedTabs.delete(tabId)
    await detachTabImmediately(tabId)
    return { ok: true }
  }

  if (method === 'nav') {
    const act = String(params.action || '')
    if (act === 'back') await chrome.tabs.goBack(tabId).catch(() => {})
    else if (act === 'forward') await chrome.tabs.goForward(tabId).catch(() => {})
    else if (act === 'reload') await chrome.tabs.reload(tabId).catch(() => {})
    await sleep(150)
    await refreshTabsAndDiff({ fullSync: false })
    return { ok: true }
  }

  if (method === 'navigate') {
    const url = String(params.url || '').trim()
    if (!url) throw new Error('url is required')
    const fullUrl = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url) ? url : `https://${url}`
    const timeoutMs = Math.min(20000, Math.max(2000, Number(params.timeoutMs) || 12000))
    const before = await chrome.tabs.get(tabId).catch(() => null)
    const prevUrl = String((before && before.url) || '')

    let isSameDocHash = false
    try {
      const u1 = new URL(prevUrl)
      const u2 = new URL(fullUrl)
      isSameDocHash = u1.origin === u2.origin && u1.pathname === u2.pathname && u1.search === u2.search && u1.hash !== u2.hash
    } catch {}

    if (isSameDocHash) {
      await chrome.tabs.update(tabId, { url: fullUrl })
      await sleep(350)
    } else {
      await new Promise((resolve) => {
        let done = false
        let seenLoading = false
        let settledTimer = null
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(timer)
          if (settledTimer) clearTimeout(settledTimer)
          try { chrome.tabs.onUpdated.removeListener(onUpdated) } catch {}
          try { chrome.tabs.onRemoved.removeListener(onRemoved) } catch {}
          resolve()
        }
        const onUpdated = (id, changeInfo, tab) => {
          if (id !== tabId) return
          if (changeInfo.status === 'loading') seenLoading = true
          if (changeInfo.status === 'complete' && (seenLoading || (tab && tab.url && tab.url !== prevUrl))) {
            finish()
          }
        }
        const onRemoved = (id) => {
          if (id === tabId) finish()
        }
        const timer = setTimeout(finish, timeoutMs)
        chrome.tabs.onUpdated.addListener(onUpdated)
        chrome.tabs.onRemoved.addListener(onRemoved)
        chrome.tabs.update(tabId, { url: fullUrl }).then(() => {
          // If target URL is identical or instant-cached, check after a short beat so we don't hang until timeoutMs
          settledTimer = setTimeout(async () => {
            if (done || seenLoading) return
            const cur = await chrome.tabs.get(tabId).catch(() => null)
            if (cur && cur.status === 'complete' && cur.url && (cur.url !== prevUrl || cur.url === fullUrl)) {
              finish()
            }
          }, 900)
        }).catch(() => finish())
      })
    }

    const updated = await chrome.tabs.get(tabId).catch(() => null)
    await refreshTabsAndDiff({ fullSync: false })
    return { ok: true, url: (updated && (updated.url || updated.pendingUrl)) || fullUrl, title: (updated && updated.title) || '' }
  }

  if (method === 'set_muted') {
    const muted = !!params.muted
    const updated = await chrome.tabs.update(tabId, { muted })
    await refreshTabsAndDiff({ fullSync: false }).catch(() => {})
    return { ok: true, muted: !!(updated && updated.mutedInfo && updated.mutedInfo.muted) }
  }

  // Methods below require CDP attach (AI_BUSY)
  const d = await ensureAttached(tabId)
  d.busyCount += 1
  let mouse
  try {
    if (method === 'screenshot') {
      await cdpSend(tabId, 'Page.enable', {}).catch(() => {})
      const cap = await cdpSend(tabId, 'Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: !!params.fullPage
      })
      const tab = await chrome.tabs.get(tabId).catch(() => null)
      return { dataBase64: cap.data, url: (tab && tab.url) || '' }
    }

    if (method === 'input') {
      const kind = params.kind
      if (kind === 'mouse') {
        await cdpSend(tabId, 'Input.dispatchMouseEvent', {
          type: params.eventType,
          x: Number(params.x) || 0,
          y: Number(params.y) || 0,
          button: params.button || 'left',
          clickCount: params.clickCount || (params.eventType === 'mouseMoved' ? 0 : 1),
          modifiers: Number(params.modifiers) || 0
        })
      } else if (kind === 'wheel') {
        await cdpSend(tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: Number(params.x) || 0,
          y: Number(params.y) || 0,
          deltaX: Number(params.deltaX) || 0,
          deltaY: Number(params.deltaY) || 0,
          modifiers: Number(params.modifiers) || 0
        })
      } else if (kind === 'key') {
        await cdpSend(tabId, 'Input.dispatchKeyEvent', {
          type: params.eventType,
          key: params.key || '',
          code: params.code || '',
          text: params.text || undefined,
          windowsVirtualKeyCode: Number(params.keyCode) || 0,
          modifiers: Number(params.modifiers) || 0
        })
      } else if (kind === 'insertText' && typeof params.text === 'string' && params.text.length > 0) {
        await cdpSend(tabId, 'Input.insertText', { text: params.text })
      }
      return { ok: true }
    }

    if (method === 'snapshot') {
      const maxItems = Math.max(10, Math.min(300, Number(params.maxItems) || 120))
      const scopeSel = JSON.stringify(String(params.selector || ''))
      const snap = await evalInTab(tabId, `(() => {
        const root = ${scopeSel} ? document.querySelector(${scopeSel}) : document.body;
        if (!root) return { url: location.href, title: document.title, items: [], truncated: false };
        const cssPath = (el) => {
          if (el.id) return '#' + CSS.escape(el.id);
          const parts = [];
          let cur = el;
          while (cur && cur.nodeType === 1 && parts.length < 5) {
            let p = cur.tagName.toLowerCase();
            if (cur.classList && cur.classList.length) {
              const cls = Array.from(cur.classList).slice(0, 2).map((c) => '.' + CSS.escape(c)).join('');
              p += cls;
            }
            const parent = cur.parentElement;
            if (parent) {
              const sibs = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
              if (sibs.length > 1) p += ':nth-of-type(' + (sibs.indexOf(cur) + 1) + ')';
            }
            parts.unshift(p);
            if (cur.id) break;
            cur = parent;
          }
          return parts.join(' > ');
        };
        const MODAL_SEL = 'dialog[open],[role="dialog"],[aria-modal="true"],.el-dialog,.el-message-box,.ant-modal,.modal,.dialog,.auth-modal';
        const isInModal = (el) => {
          if (el.closest && el.closest(MODAL_SEL)) return true;
          let cur = el.parentElement;
          while (cur && cur !== document.body) {
            const cs = getComputedStyle(cur);
            const z = parseInt(cs.zIndex, 10);
            if (cs.position === 'fixed' && Number.isFinite(z) && z >= 50) {
              const cr = cur.getBoundingClientRect();
              if (cr.width >= 200 && cr.height >= 120) return true;
            }
            cur = cur.parentElement;
          }
          return false;
        };
        const nodes = root.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[role="textbox"],[contenteditable="true"],[onclick]');
        const modalItems = [];
        const normalItems = [];
        for (const el of nodes) {
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          const st = getComputedStyle(el);
          if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) continue;
          if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) continue;
          const isPwd = el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'password';
          const safeVal = isPwd ? (el.value ? '•'.repeat(Math.min(String(el.value).length, 32)) : '') : el.value;
          const inModal = isInModal(el);
          const item = {
            tag: el.tagName.toLowerCase(),
            role: el.getAttribute('role') || undefined,
            type: el.getAttribute('type') || undefined,
            ...(inModal ? { inModal: true } : {}),
            text: (el.innerText || safeVal || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().slice(0, 120),
            selector: cssPath(el),
            box: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }
          };
          if (inModal) modalItems.push(item);
          else normalItems.push(item);
        }
        const combined = modalItems.length ? modalItems.concat(normalItems) : normalItems;
        const truncated = combined.length > ${maxItems};
        const items = combined.slice(0, ${maxItems});
        return {
          url: location.href,
          title: document.title,
          scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
          viewport: { width: window.innerWidth, height: window.innerHeight },
          items,
          truncated
        };
      })()`)
      if (params.includeScreenshot) {
        const cap = await cdpSend(tabId, 'Page.captureScreenshot', { format: 'png' }).catch(() => null)
        if (cap && cap.data) snap.screenshotBase64 = cap.data
      }
      return snap
    }

    if (method === 'act') {
      if (d.acting) throw new Error('Another browser_act is running on this tab')
      d.acting = true
      mouse = d.mouse ??= { x: 0, y: 0, button: null, keepPressed: false }
      const steps = Array.isArray(params.steps) ? params.steps : []
      const results = []
      let autoReleasedMouse
      for (let i = 0; i < steps.length; i++) {
        if (d.mouse !== mouse) throw new Error('Mouse action interrupted')
        const step = steps[i] || {}
        const action = String(step.action || '').trim()
        try {
          if (['drag', 'mousedown', 'mousemove', 'mouseup'].includes(action)) {
            const start = Date.now()
            const result = await mouseAction(tabId, d, mouse, { ...step, action })
            results.push({ index: i, action, ok: true, ...result, ms: Date.now() - start })
          } else if (action === 'wait') {
            if (step.ms) {
              await sleep(Math.min(30000, Math.max(0, Number(step.ms))))
              results.push({ index: i, action, ok: true })
            } else if (step.selector) {
              const deadline = Date.now() + (Number(step.timeoutMs) || 4500)
              let found = false
              while (Date.now() < deadline) {
                found = await evalInTab(tabId, `!!document.querySelector(${JSON.stringify(step.selector)})`)
                if (found) break
                await sleep(120)
              }
              if (!found) throw new Error(`Timeout waiting for selector: ${step.selector}`)
              results.push({ index: i, action, ok: true })
            } else {
              await sleep(200)
              results.push({ index: i, action, ok: true })
            }
          } else if (action === 'upload' || action === 'set_files') {
            const files = Array.isArray(step.files) ? step.files : (step.file ? [step.file] : [])
            const sel = String(step.selector || 'input[type="file"]')
            await cdpSend(tabId, 'DOM.enable', {})
            const doc = await cdpSend(tabId, 'DOM.getDocument', { depth: -1 })
            const q = await cdpSend(tabId, 'DOM.querySelector', { nodeId: doc.root.nodeId, selector: sel })
            if (!q || !q.nodeId) throw new Error(`File input not found: ${sel}`)
            await cdpSend(tabId, 'DOM.setFileInputFiles', { nodeId: q.nodeId, files })
            results.push({ index: i, action, ok: true, count: files.length })
          } else if (action === 'paste_text') {
            if (step.selector) {
              await evalInTab(tabId, `(() => { const el = document.querySelector(${JSON.stringify(String(step.selector))}); if (!el) throw new Error('Selector not found'); el.focus(); if (document.activeElement !== el) throw new Error('insertText target could not receive focus'); })()`)
            }
            const text = String(step.text ?? '')
            if (text.length > 0) {
              await cdpSend(tabId, 'Input.insertText', { text })
            }
            results.push({ index: i, action: 'press', ok: true, key: String(step.originalKey || 'Control+v'), pastedLength: text.length, via: 'clipboard-insertText' })
          } else if (action === 'press') {
            const rawKey = String(step.key || 'Enter').trim()
            if (step.selector) {
              await evalInTab(tabId, `(() => { const el = document.querySelector(${JSON.stringify(String(step.selector))}); if (!el) throw new Error('Selector not found'); el.focus(); })()`)
            }
            const parts = rawKey.split('+').map((s) => s.trim()).filter(Boolean)
            let modifiers = 0
            const nonMods = []
            for (const p of parts) {
              const low = p.toLowerCase()
              if (low === 'alt') modifiers |= 1
              else if (low === 'ctrl' || low === 'control') modifiers |= 2
              else if (low === 'meta' || low === 'cmd' || low === 'command') modifiers |= 4
              else if (low === 'shift') modifiers |= 8
              else nonMods.push(p)
            }
            const mainKey = nonMods.length ? nonMods[nonMods.length - 1] : rawKey
            const mainLow = mainKey.toLowerCase()
            const isSingleAlpha = mainKey.length === 1 && /[a-zA-Z]/.test(mainKey)
            const code = isSingleAlpha
              ? `Key${mainKey.toUpperCase()}`
              : (mainKey.length === 1 && /[0-9]/.test(mainKey) ? `Digit${mainKey}` : mainKey)
            const vkMap = { enter: 13, tab: 9, escape: 27, esc: 27, backspace: 8, delete: 46, space: 32, ' ': 32, arrowup: 38, arrowdown: 40, arrowleft: 37, arrowright: 39 }
            const windowsVirtualKeyCode = isSingleAlpha
              ? mainKey.toUpperCase().charCodeAt(0)
              : (mainKey.length === 1 && /[0-9]/.test(mainKey) ? mainKey.charCodeAt(0) : (vkMap[mainLow] || 0))
            const commands = []
            if ((modifiers & 2) || (modifiers & 4)) {
              if (mainLow === 'v') commands.push('paste')
              else if (mainLow === 'a') commands.push('selectAll')
              else if (mainLow === 'c') commands.push('copy')
              else if (mainLow === 'x') commands.push('cut')
            }
            const downParams = {
              type: 'keyDown',
              key: mainKey,
              code,
              modifiers,
              ...(windowsVirtualKeyCode ? { windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode } : {}),
              ...(commands.length ? { commands } : {})
            }
            const upParams = {
              type: 'keyUp',
              key: mainKey,
              code,
              modifiers,
              ...(windowsVirtualKeyCode ? { windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode } : {})
            }
            await cdpSend(tabId, 'Input.dispatchKeyEvent', downParams)
            await cdpSend(tabId, 'Input.dispatchKeyEvent', upParams)
            results.push({ index: i, action, ok: true, key: rawKey, modifiers, ...(commands.length ? { commands } : {}) })
          } else if (action === 'scroll') {
            results.push({ index: i, action, ok: true, ...await scrollExternal(tabId, step) })
          } else if (action === 'text') {
            const sel = JSON.stringify(String(step.selector || 'body'))
            const maxChars = Math.min(8000, Math.max(50, Number(step.maxChars) || 1500))
            if (step.all) {
              const texts = await evalInTab(tabId, `Array.from(document.querySelectorAll(${sel})).map((e) => (e.innerText || e.textContent || '').trim().slice(0, ${maxChars}))`)
              results.push({ index: i, action, ok: true, texts })
            } else {
              const text = await evalInTab(tabId, `(() => { const el = document.querySelector(${sel}); if (!el) throw new Error('Selector not found'); return (el.innerText || el.textContent || '').trim().slice(0, ${maxChars}); })()`)
              results.push({ index: i, action, ok: true, text })
            }
          } else if (action === 'box') {
            const sel = JSON.stringify(String(step.selector || ''))
            const box = await evalInTab(tabId, `(() => { const el = document.querySelector(${sel}); if (!el) throw new Error('Selector not found'); const r = el.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }; })()`)
            results.push({ index: i, action, ok: true, box })
          } else if (action === 'click' || action === 'hover') {
            if (action === 'click' && mouse.button) throw new Error('Mouse button already held: ' + mouse.button)
            let cx = Number(step.x)
            let cy = Number(step.y)
            let matchedDesc = null
            const usedLocator = !Number.isFinite(cx) || !Number.isFinite(cy)
            if (usedLocator) {
              const box = await evalInTab(tabId, `(() => {
                const sel = ${JSON.stringify(step.selector ? String(step.selector) : '')};
                const targetRaw = ${JSON.stringify(step.text ? String(step.text) : '')};
                const exact = ${step.exact ? 'true' : 'false'};
                const force = ${step.force ? 'true' : 'false'};
                const isClick = ${action === 'click' ? 'true' : 'false'};
                const normText = (v) => String(v || '').replace(/\\s+/g, ' ').trim();
                const target = normText(targetRaw);
                const INTERACTIVE_SEL = 'button,a,[role="button"],[role="tab"],[role="menuitem"],input[type="button"],input[type="submit"]';
                const MODAL_SEL = 'dialog[open],[role="dialog"],[aria-modal="true"],.el-dialog,.el-message-box,.ant-modal,.modal,.dialog';
                const describe = (n) => {
                  if (!n || n.nodeType !== 1) return String(n);
                  let s = n.tagName.toLowerCase();
                  if (n.id) s += '#' + n.id;
                  if (n.classList && n.classList.length) s += '.' + Array.from(n.classList).slice(0, 2).join('.');
                  return '<' + s + '>';
                };
                const isVis = (n) => {
                  if (!n || n.nodeType !== 1) return false;
                  const st = getComputedStyle(n);
                  if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
                  const r = n.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                };
                const getText = (n) => {
                  const isPwd = n.tagName === 'INPUT' && String(n.type || '').toLowerCase() === 'password';
                  const v = isPwd ? '' : n.value;
                  return normText(n.innerText || n.textContent || v || n.getAttribute('aria-label') || '');
                };
                const isInteractive = (n) => {
                  if (!n || n.nodeType !== 1) return false;
                  if (n.matches(INTERACTIVE_SEL) || n.closest(INTERACTIVE_SEL)) return true;
                  try { return getComputedStyle(n).cursor === 'pointer'; } catch { return false; }
                };
                const inModal = (n) => !!(n && n.closest && n.closest(MODAL_SEL));
                const rawList = sel
                  ? Array.from(document.querySelectorAll(sel))
                  : Array.from(document.querySelectorAll('a,button,[role="button"],[role="tab"],[role="menuitem"],li,span,div,label,input,textarea'));
                let cands = rawList.filter(isVis);
                if (target) {
                  cands = cands.filter((n) => {
                    const t = getText(n);
                    return exact ? t === target : t.includes(target);
                  });
                  cands.sort((a, b) => {
                    if (!sel) {
                      const ia = isInteractive(a) ? 0 : 1;
                      const ib = isInteractive(b) ? 0 : 1;
                      if (ia !== ib) return ia - ib;
                      const ma = inModal(a) ? 0 : 1;
                      const mb = inModal(b) ? 0 : 1;
                      if (ma !== mb) return ma - mb;
                    }
                    const ea = getText(a) === target ? 0 : 1;
                    const eb = getText(b) === target ? 0 : 1;
                    if (ea !== eb) return ea - eb;
                    const ra = a.getBoundingClientRect();
                    const rb = b.getBoundingClientRect();
                    return (ra.width * ra.height) - (rb.width * rb.height);
                  });
                }
                let el = cands[0] || null;
                if (!el) throw new Error('Element not found or not visible');
                const clickableAncestor = el.closest('button, a, [role="button"]');
                if (clickableAncestor && isVis(clickableAncestor)) {
                  el = clickableAncestor;
                }
                if (isClick && !force && (el.disabled || el.getAttribute('aria-disabled') === 'true')) {
                  throw new Error('Element is disabled: ' + describe(el));
                }
                el.scrollIntoView({ block: 'center', inline: 'center' });
                const r = el.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) throw new Error('Element has zero bounding box');
                const x = r.left + r.width / 2;
                const y = r.top + r.height / 2;
                if (isClick && !force) {
                  const hit = document.elementFromPoint(x, y);
                  if (!hit) {
                    throw new Error('Element is outside viewport or not hittable at (' + Math.round(x) + ', ' + Math.round(y) + ')');
                  }
                  if (hit !== el && !el.contains(hit)) {
                    throw new Error('Element is obscured: ' + describe(hit) + ' intercepts pointer events at (' + Math.round(x) + ', ' + Math.round(y) + ')');
                  }
                }
                return { x, y, matched: describe(el) };
              })()`)
              cx = box.x
              cy = box.y
              matchedDesc = box.matched || null
            }
            const actLabelWord = action === 'click' ? '点击' : '悬停'
            const actHint = String(step.text || step.selector || matchedDesc || '').trim().slice(0, 18)
            const cursorLabel = actHint ? `browser_act · ${actLabelWord} ${actHint}` : `browser_act · ${actLabelWord}`
            emitAiCursor(tabId, { x: cx, y: cy, action, label: cursorLabel, ripple: action === 'click' })
            if (action === 'click') {
              await sleep(80)
            }
            await moveMouse(tabId, d, mouse, { x: cx, y: cy })
            if (action === 'click') {
              await pressMouse(tabId, mouse, step.button || 'left', false)
              await releaseMouse(tabId, mouse)
            }
            results.push({ index: i, action, ok: true, x: Math.round(cx), y: Math.round(cy), hitTest: usedLocator ? 'ok' : 'coords', ...(matchedDesc ? { matched: matchedDesc } : {}) })
          } else if (action === 'fill') {
            const sel = JSON.stringify(String(step.selector || ''))
            const val = JSON.stringify(String(step.value ?? ''))
            const pos = await evalInTab(tabId, `(() => {
              const el = document.querySelector(${sel});
              if (!el) throw new Error('Input element not found');
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
            })()`)
            if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
              const fillHint = String(step.selector || '').trim().slice(0, 18)
              emitAiCursor(tabId, { x: pos.x, y: pos.y, action: 'fill', label: fillHint ? `browser_act · 输入 ${fillHint}` : 'browser_act · 输入', ripple: false })
            }
            await evalInTab(tabId, `(() => {
              const el = document.querySelector(${sel});
              if (!el) throw new Error('Input element not found');
              el.focus();
              if ('value' in el) {
                const proto = Object.getPrototypeOf(el);
                const desc = Object.getOwnPropertyDescriptor(proto, 'value');
                if (desc && desc.set) desc.set.call(el, ${val});
                else el.value = ${val};
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
              } else if (el.isContentEditable) {
                el.textContent = ${val};
                el.dispatchEvent(new Event('input', { bubbles: true }));
              }
            })()`)
            results.push({ index: i, action, ok: true, ...(pos ? { x: pos.x, y: pos.y } : {}) })
          } else if (action === 'select') {
            const sel = JSON.stringify(String(step.selector || ''))
            const val = JSON.stringify(step.value !== undefined ? String(step.value) : null)
            const lbl = JSON.stringify(step.label !== undefined ? String(step.label) : null)
            const idx = Number.isInteger(step.index) ? step.index : -1
            await evalInTab(tabId, `(() => {
              const el = document.querySelector(${sel});
              if (!el || el.tagName !== 'SELECT') throw new Error('Select element not found');
              let opt = null;
              if (${val} !== null) opt = Array.from(el.options).find((o) => o.value === ${val});
              else if (${lbl} !== null) opt = Array.from(el.options).find((o) => o.text.trim() === ${lbl});
              else if (${idx} >= 0) opt = el.options[${idx}] || null;
              if (!opt) throw new Error('Option not found');
              el.value = opt.value;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            })()`)
            results.push({ index: i, action, ok: true })
          } else {
            throw new Error(`Unsupported external action: ${action}`)
          }
        } catch (err) {
          const errMsg = String(err && err.message || err)
          if (step.stopOnError === false) {
            if (mouse.button && d.mouse === mouse) autoReleasedMouse = await releaseMouse(tabId, mouse)
            const hitTest = /obscured|intercepts/i.test(errMsg)
              ? 'obscured'
              : /not found|not visible|zero bounding|outside viewport/i.test(errMsg)
                ? 'not-found'
                : undefined
            results.push({ index: i, action, ok: false, error: errMsg, ...(hitTest ? { hitTest } : {}) })
          } else {
            throw err
          }
        }
      }
      if (mouse.button && !mouse.keepPressed && d.mouse === mouse) autoReleasedMouse = await releaseMouse(tabId, mouse)
      const tab = await chrome.tabs.get(tabId).catch(() => null)
      return { ok: true, results, url: (tab && tab.url) || '', title: (tab && tab.title) || '',
        ...(autoReleasedMouse ? { autoReleasedMouse } : {}) }
    }

    if (method === 'pick') {
      const action = String((params && params.action) || '').trim()
      if (action === 'clear') {
        await evalInTab(tabId, '(() => { window.__dshAbPick = null; return true; })()').catch(() => {})
        return null
      }
      const px = Number(params && params.x) || 0
      const py = Number(params && params.y) || 0
      const deltaY = Number(params && params.deltaY) || 0
      const key = String((params && params.key) || '')
      return evalInTab(tabId, `(() => {
        const action = ${JSON.stringify(action)};
        const x = ${JSON.stringify(px)};
        const y = ${JSON.stringify(py)};
        const deltaY = ${JSON.stringify(deltaY)};
        const key = ${JSON.stringify(key)};
        const PICK_MAX_ATTRS = 8;
        const PICK_MAX_TEXT = 80;
        const PICK_TOKEN_OPEN = 'element\\u00ab';
        const PICK_TOKEN_CLOSE = '\\u00bb';
        function pickSelector(el) {
          if (el.id) return '#' + CSS.escape(el.id);
          const parts = [];
          let cur = el;
          while (cur && parts.length < 4) {
            let part = cur.tagName.toLowerCase();
            const classes = [];
            for (let i = 0; i < cur.classList.length && classes.length < 2; i += 1) {
              classes.push(CSS.escape(cur.classList[i]));
            }
            if (classes.length) part += '.' + classes.join('.');
            const sameTag = [];
            if (cur.parentElement) {
              const kids = cur.parentElement.children;
              for (let j = 0; j < kids.length; j += 1) {
                if (kids[j].tagName === cur.tagName) sameTag.push(kids[j]);
              }
            }
            if (sameTag.length > 1) part += ':nth-of-type(' + (sameTag.indexOf(cur) + 1) + ')';
            parts.unshift(part);
            cur = cur.parentElement;
          }
          return parts.join(' > ');
        }
        function pickEscape(text) {
          return String(text).replace(/\\\\/g, '\\\\\\\\').replace(/\\u00ab/g, '\\\\u00ab').replace(/\\u00bb/g, '\\\\u00bb');
        }
        function pickHtmlElement(el) {
          const attrs = el.attributes;
          const parts = [];
          for (let i = 0; i < attrs.length && i < PICK_MAX_ATTRS; i += 1) {
            parts.push(attrs[i].name + '="' + String(attrs[i].value).replace(/"/g, '\\\\"') + '"');
          }
          if (attrs.length > PICK_MAX_ATTRS) parts.push('...+' + (attrs.length - PICK_MAX_ATTRS) + ' more');
          const tag = el.tagName.toLowerCase();
          const text = String(el.textContent || '').trim().replace(/\\s+/g, ' ');
          return '<' + tag + (parts.length ? ' ' + parts.join(' ') : '') + '>' +
            (text.length > PICK_MAX_TEXT ? text.slice(0, PICK_MAX_TEXT) + '\\u2026' : text) + '</' + tag + '>';
        }
        function pickToken(el) {
          const r = el.getBoundingClientRect();
          const lines = [
            'DOM Path: ' + pickSelector(el),
            'Position: top=' + Math.round(r.top) + 'px, left=' + Math.round(r.left) +
              'px, width=' + Math.round(r.width) + 'px, height=' + Math.round(r.height) + 'px',
            'HTML Element: ' + pickHtmlElement(el)
          ];
          return PICK_TOKEN_OPEN + pickEscape(lines.join('\\n')) + PICK_TOKEN_CLOSE;
        }
        function pickStackAt(px, py) {
          let list = [];
          try { list = document.elementsFromPoint(px, py); } catch { list = []; }
          const kept = [];
          for (let i = 0; i < list.length; i += 1) {
            if (list[i] && list[i].nodeType === 1) kept.push(list[i]);
          }
          let cur = kept.length ? kept[kept.length - 1] : null;
          while (cur && cur.parentElement) {
            cur = cur.parentElement;
            if (kept.indexOf(cur) < 0) kept.push(cur);
          }
          return kept;
        }
        function rectOf(el) {
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, width: r.width, height: r.height };
        }
        let st = window.__dshAbPick;
        if (!st || typeof st !== 'object') {
          st = { stack: [], current: null };
          window.__dshAbPick = st;
        }
        if (action === 'hover') {
          const list = pickStackAt(x, y);
          if (!list.length) {
            st.stack = [];
            st.current = null;
            return { type: 'pick_hover', rect: null };
          }
          st.stack = list;
          st.current = list[0];
          return {
            type: 'pick_hover',
            rect: rectOf(st.current),
            vw: window.innerWidth || 0,
            vh: window.innerHeight || 0,
            tag: '<' + st.current.tagName.toLowerCase() + '>',
            selector: pickSelector(st.current)
          };
        }
        if (action === 'step') {
          const hovered = st.current;
          if (!hovered || !hovered.isConnected) return null;
          const stack = Array.isArray(st.stack) ? st.stack : [];
          const at = stack.indexOf(hovered);
          let target = null;
          if (at >= 0) {
            const next = deltaY < 0 ? Math.min(at + 1, stack.length - 1) : Math.max(at - 1, 0);
            target = stack[next] || null;
          } else {
            target = deltaY < 0 ? hovered.parentElement : hovered.firstElementChild;
          }
          if (!target || target.nodeType !== 1) return null;
          st.current = target;
          return {
            type: 'pick_hover',
            rect: rectOf(target),
            vw: window.innerWidth || 0,
            vh: window.innerHeight || 0,
            tag: '<' + target.tagName.toLowerCase() + '>',
            selector: pickSelector(target)
          };
        }
        if (action === 'key') {
          const hovered = st.current;
          if (!hovered || !hovered.isConnected) return null;
          let target = null;
          if (key === 'ArrowUp') target = hovered.parentElement;
          else if (key === 'ArrowDown') target = hovered.firstElementChild;
          else if (key === 'ArrowLeft' || key === 'ArrowRight') {
            const parent = hovered.parentElement;
            if (parent) {
              const sibs = [];
              for (let i = 0; i < parent.children.length; i += 1) sibs.push(parent.children[i]);
              target = sibs[sibs.indexOf(hovered) + (key === 'ArrowRight' ? 1 : -1)] || null;
            }
          }
          if (!target || target.nodeType !== 1) return null;
          st.current = target;
          return {
            type: 'pick_hover',
            rect: rectOf(target),
            vw: window.innerWidth || 0,
            vh: window.innerHeight || 0,
            tag: '<' + target.tagName.toLowerCase() + '>',
            selector: pickSelector(target)
          };
        }
        if (action === 'click') {
          let el = (st.current && st.current.isConnected) ? st.current : null;
          if (!el) {
            const list = pickStackAt(x, y);
            if (list.length) {
              st.stack = list;
              el = list[0];
              st.current = el;
            }
          }
          if (!el || el.nodeType !== 1) return null;
          return {
            type: 'pick_result',
            token: pickToken(el),
            tag: '<' + el.tagName.toLowerCase() + '>',
            rect: rectOf(el),
            selector: pickSelector(el)
          };
        }
        return null;
      })()`).catch(() => null)
    }

    if (method === 'uiBlockCapture') {
      const extractorSource = typeof params.extractorSource === 'string' ? params.extractorSource : ''
      const opts = (params && params.opts && typeof params.opts === 'object') ? params.opts : {}
      const needScreenshot = !params || params.needScreenshot !== false

      await cdpSend(tabId, 'Runtime.enable', {}).catch(() => {})
      await cdpSend(tabId, 'Runtime.addBinding', { name: '__dshRelayCaptureFetch' })

      captureBindingHandlers.set(tabId, (rawPayload) => {
        let req = null
        try { req = JSON.parse(String(rawPayload || '')) } catch { return }
        if (!req || !req.reqId) return
        fetchResourceForCapture(req.url, req.maxBytes).then((res) => {
          const expr = `(function(){ const fn = globalThis.__dshRelayCaptureResolve; if (typeof fn === 'function') fn(${JSON.stringify(req.reqId)}, ${JSON.stringify(res)}); })()`
          cdpSend(tabId, 'Runtime.evaluate', { expression: expr, returnByValue: false }).catch(() => {})
        }).catch((err) => {
          const fallback = { ok: false, error: String((err && err.message) || err) }
          const expr = `(function(){ const fn = globalThis.__dshRelayCaptureResolve; if (typeof fn === 'function') fn(${JSON.stringify(req.reqId)}, ${JSON.stringify(fallback)}); })()`
          cdpSend(tabId, 'Runtime.evaluate', { expression: expr, returnByValue: false }).catch(() => {})
        })
      })

      try {
        const hasExtractor = await evalInTab(
          tabId,
          `Boolean(globalThis.dshPageCapture && typeof globalThis.dshPageCapture.extract === 'function')`
        )
        if (!hasExtractor) {
          if (!extractorSource) {
            throw new Error('extractorSource is required when dshPageCapture is not loaded')
          }
          await evalInTab(tabId, extractorSource)
        }

        const out = await evalInTab(tabId, `(async () => {
          const opts = ${JSON.stringify(opts)};
          const hadChrome = typeof globalThis.chrome !== 'undefined';
          const origChrome = globalThis.chrome;
          const hadRuntime = Boolean(origChrome && typeof origChrome.runtime !== 'undefined');
          const origRuntime = origChrome && origChrome.runtime;
          const hadSendMessage = Boolean(origRuntime && typeof origRuntime.sendMessage !== 'undefined');
          const origSendMessage = origRuntime && origRuntime.sendMessage;
          const pending = new Map();
          let seq = 0;

          globalThis.__dshRelayCaptureResolve = (reqId, res) => {
            const entry = pending.get(reqId);
            if (!entry) return;
            pending.delete(reqId);
            clearTimeout(entry.timer);
            entry.resolve(res);
          };

          const shimmedSendMessage = function(msg, cb) {
            if (msg && msg.type === 'dsh-capture-fetch') {
              const reqId = 'cf_' + (++seq);
              const p = new Promise((resolve) => {
                const timer = setTimeout(() => {
                  pending.delete(reqId);
                  resolve({ ok: false, error: 'bridge fetch timeout' });
                }, 20000);
                pending.set(reqId, { resolve, timer });
                try {
                  globalThis.__dshRelayCaptureFetch(JSON.stringify({
                    reqId,
                    url: String(msg.url || ''),
                    maxBytes: Number(msg.maxBytes) || 0
                  }));
                } catch (e) {
                  pending.delete(reqId);
                  clearTimeout(timer);
                  resolve({ ok: false, error: String((e && e.message) || e) });
                }
              });
              if (typeof cb === 'function') {
                p.then((r) => { try { cb(r); } catch {} });
                return;
              }
              return p;
            }
            if (typeof origSendMessage === 'function') {
              return origSendMessage.apply(origRuntime, arguments);
            }
            return undefined;
          };

          let createdChrome = false;
          let createdRuntime = false;
          try {
            if (!globalThis.chrome) {
              globalThis.chrome = {};
              createdChrome = true;
            }
            if (!globalThis.chrome.runtime) {
              globalThis.chrome.runtime = {};
              createdRuntime = true;
            }
            globalThis.chrome.runtime.sendMessage = shimmedSendMessage;

            if (!globalThis.dshPageCapture || typeof globalThis.dshPageCapture.extract !== 'function') {
              throw new Error('dshPageCapture.extract unavailable');
            }
            return await globalThis.dshPageCapture.extract(document, opts);
          } finally {
            for (const entry of pending.values()) {
              clearTimeout(entry.timer);
              try { entry.resolve({ ok: false, error: 'capture finished' }); } catch {}
            }
            pending.clear();
            try { delete globalThis.__dshRelayCaptureResolve; } catch {}
            try {
              if (createdChrome) {
                if (!hadChrome) delete globalThis.chrome;
                else globalThis.chrome = origChrome;
              } else if (createdRuntime) {
                if (!hadRuntime) delete globalThis.chrome.runtime;
                else globalThis.chrome.runtime = origRuntime;
              } else if (globalThis.chrome && globalThis.chrome.runtime) {
                if (hadSendMessage) globalThis.chrome.runtime.sendMessage = origSendMessage;
                else delete globalThis.chrome.runtime.sendMessage;
              }
            } catch {}
          }
        })()`)

        let screenshotBase64 = ''
        let screenshotError = ''
        if (needScreenshot && out && out.report && out.report.screenshot) {
          try {
            const cap = await cdpSend(tabId, 'Page.captureScreenshot', { format: 'png' })
            if (cap && cap.data) {
              screenshotBase64 = cap.data
            }
          } catch (err) {
            screenshotError = String((err && err.message) || err)
          }
        }

        return {
          ok: true,
          files: (out && out.files) || [],
          report: (out && out.report) || {},
          screenshotBase64,
          screenshotError
        }
      } finally {
        captureBindingHandlers.delete(tabId)
        await cdpSend(tabId, 'Runtime.removeBinding', { name: '__dshRelayCaptureFetch' }).catch(() => {})
      }
    }

    throw new Error(`Unknown RPC method: ${method}`)
  } catch (err) {
    if (mouse && mouse === d.mouse && mouse.button) {
      await releaseMouse(tabId, mouse).catch(() => { d.mouse = null })
    }
    throw err
  } finally {
    if (mouse) d.acting = false
    d.busyCount = Math.max(0, d.busyCount - 1)
    if (d.busyCount === 0 && !d.screencastActive) {
      scheduleGraceDetach(tabId)
    }
  }
}

// ============================================================================
// Persistent WebSocket Lifecycle
// ============================================================================

function clearReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
}

async function disconnectWs({ detach = false } = {}) {
  clearReconnect()
  wsConnected = false
  wsPort = 0
  if (ws) {
    try { ws.onclose = null; ws.onerror = null; ws.onmessage = null; ws.close() } catch {}
    ws = null
  }
  watchedTabs.clear()
  if (detach) {
    await detachAllTabs()
  } else {
    await Promise.all(Array.from(debuggerState.keys(), interruptMouse))
  }
  setBadge()
}

function scheduleReconnect() {
  if (!enabled) return
  clearReconnect()
  const delay = reconnectDelayMs
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    connectToDsh().catch(() => {})
  }, delay)
  reconnectDelayMs = Math.min(reconnectDelayMs + 1000, 5000)
}

async function connectToDsh() {
  if (!enabled) return
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return

  const targetPort = RELAY_PORT
  const url = `ws://${RELAY_HOST}:${RELAY_PORT}/relay?role=relay&instanceId=${encodeURIComponent(instanceId)}`
  try {
    const sock = new WebSocket(url)
    ws = sock
    wsPort = targetPort

    sock.onopen = async () => {
      if (ws !== sock || !enabled) {
        try { sock.close() } catch {}
        return
      }
      wsConnected = true
      lastError = ''
      reconnectDelayMs = 1000
      setBadge()

      const tabs = await collectTabsSnapshot()
      tabCache.clear()
      for (const t of tabs) tabCache.set(t.tabId, t)
      sendWs({
        type: 'hello',
        instanceId,
        browserName: detectBrowserName(),
        version: chrome.runtime.getManifest().version,
        tabs
      })
    }

    sock.onmessage = async (ev) => {
      let msg
      try { msg = JSON.parse(String(ev.data)) } catch { return }
      if (!msg || typeof msg !== 'object') return

      if (msg.type === 'ping') {
        sendWs({ type: 'pong', instanceId, ts: msg.ts || Date.now() })
        return
      }

      if (msg.type === 'welcome') return

      if (msg.type === 'dsh_instances') {
        dshInstances = Array.isArray(msg.instances) ? msg.instances : []
        defaultDshInstanceId = msg.defaultDshInstanceId || null
        const onlineIds = new Set(dshInstances.map((x) => x && x.dshInstanceId).filter(Boolean))
        for (const [winId, ownerId] of windowOwners.entries()) {
          if (ownerId && onlineIds.has(ownerId)) {
            sendWs({ type: 'assign_window', windowId: winId, dshInstanceId: ownerId })
          }
        }
        return
      }

      if (msg.type === 'assign_window_ack') return

      if (msg.type === 'watch') {
        const tabId = Number(msg.tabId)
        if (!Number.isInteger(tabId)) return
        const isActive = msg.active !== undefined ? !!msg.active : !!msg.watch
        if (isActive) {
          watchedTabs.set(tabId, {
            quality: Number(msg.quality) || 80,
            maxWidth: Number(msg.maxWidth) || 1920,
            maxHeight: Number(msg.maxHeight) || 1200
          })
        } else {
          watchedTabs.delete(tabId)
          if (debuggerState.get(tabId)?.mouse?.button) await interruptMouse(tabId)
        }
        await reconcileTabWatch(tabId, { forceFrame: isActive })
        return
      }

      if (msg.type === 'rpc' && (msg.id || msg.rpcId)) {
        const rpcId = String(msg.id || msg.rpcId)
        const rawTabId = msg.tabId !== undefined ? msg.tabId : (msg.params && msg.params.tabId)
        const tabId = (rawTabId === undefined || rawTabId === null || rawTabId === '') ? null : Number(rawTabId)
        try {
          const result = await execRpcCommand(tabId, msg.method, msg.params || {})
          sendWs({ type: 'rpc_result', instanceId, id: rpcId, ok: true, result })
        } catch (err) {
          sendWs({
            type: 'rpc_result',
            instanceId,
            id: rpcId,
            ok: false,
            error: String(err && err.message || err)
          })
        }
      }
    }

    sock.onerror = () => {
      lastError = `无法连接 DSH (127.0.0.1:${targetPort})`
    }

    sock.onclose = async () => {
      if (ws === sock) {
        ws = null
        wsConnected = false
      }
      watchedTabs.clear()
      await detachAllTabs()
      setBadge()
      if (enabled) scheduleReconnect()
    }
  } catch (err) {
    lastError = String(err && err.message || err)
    setBadge()
    scheduleReconnect()
  }
}

async function applyEnabledState(nextEnabled) {
  enabled = !!nextEnabled
  await chrome.storage.local.set({ enabled })
  if (!enabled) {
    await chrome.alarms.clear(KEEPALIVE_ALARM).catch(() => {})
    await disconnectWs({ detach: true })
    return
  }
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 })
  await connectToDsh()
}

// ============================================================================
// Chrome Tab / Window / Alarm / Runtime Message Listeners
// ============================================================================

chrome.tabs.onActivated.addListener(() => scheduleTabRefresh())
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading' && debuggerState.get(tabId)?.mouse?.button) interruptMouse(tabId)
  if (changeInfo.url || changeInfo.title || changeInfo.status === 'complete' || changeInfo.mutedInfo !== undefined) {
    scheduleTabRefresh()
  }
  if (changeInfo.status === 'complete' && enabled && wsConnected && watchedTabs.has(tabId)) {
    const watchOpts = watchedTabs.get(tabId)
    const tab = tabCache.get(tabId)
    if (tab && tab.visibility === 'VISIBLE') {
      pushOneCaptureFrame(tabId, (watchOpts && watchOpts.quality) || 80).catch(() => {})
    }
  }
})
const attachRestartTimers = new Map() // tabId -> timerId

function scheduleAttachScreencastRestart(tabId) {
  if (!enabled || !wsConnected || !watchedTabs.has(tabId)) return
  const prev = attachRestartTimers.get(tabId)
  if (prev) clearTimeout(prev)
  const timer = setTimeout(() => {
    attachRestartTimers.delete(tabId)
    if (!enabled || !wsConnected || !watchedTabs.has(tabId)) return
    ;(async () => {
      await refreshTabsAndDiff({ fullSync: false }).catch(() => {})
      if (!enabled || !wsConnected || !watchedTabs.has(tabId)) return
      await stopScreencastIfRunning(tabId).catch(() => {})
      if (!enabled || !wsConnected || !watchedTabs.has(tabId)) return
      await reconcileTabWatch(tabId)
    })().catch(() => {})
  }, 150)
  attachRestartTimers.set(tabId, timer)
}

chrome.tabs.onCreated.addListener(() => scheduleTabRefresh())
chrome.tabs.onRemoved.addListener((tabId) => {
  const t = attachRestartTimers.get(tabId)
  if (t) {
    clearTimeout(t)
    attachRestartTimers.delete(tabId)
  }
  lastDetachedWindow.delete(tabId)
  scheduleTabRefresh()
})
chrome.tabs.onAttached.addListener((tabId, info) => {
  const oldWin = lastDetachedWindow.get(tabId)
  if (oldWin !== undefined && info && info.newWindowId !== undefined) inheritWindowOwner(oldWin, info.newWindowId)
  lastDetachedWindow.delete(tabId)
  scheduleTabRefresh()
  scheduleAttachScreencastRestart(tabId)
})
chrome.tabs.onDetached.addListener((tabId, info) => {
  if (info && info.oldWindowId !== undefined) lastDetachedWindow.set(tabId, info.oldWindowId)
  scheduleTabRefresh()
})
chrome.windows.onCreated.addListener(() => scheduleTabRefresh())
chrome.windows.onBoundsChanged.addListener(() => scheduleTabRefresh())
chrome.windows.onFocusChanged.addListener(() => scheduleTabRefresh())
chrome.windows.onRemoved.addListener((windowId) => { windowOwners.delete(windowId); scheduleTabRefresh() })

chrome.alarms.onAlarm.addListener((alarm) => {
  if (!alarm || alarm.name !== KEEPALIVE_ALARM) return
  ;(async () => {
    await loadConfig()
    if (!enabled) return
    if (wsConnected) {
      sendWs({ type: 'pong', instanceId, ts: Date.now() })
    } else {
      await connectToDsh()
    }
  })().catch(() => {})
})

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  ;(async () => {
    await loadConfig()
    if (!msg || typeof msg !== 'object') {
      sendResponse({ ok: false })
      return
    }
    if (msg.type === 'get_status') {
      if (enabled && !wsConnected) {
        connectToDsh().catch(() => {})
      }
      sendResponse({
        ok: true,
        enabled,
        instanceId,
        wsConnected,
        wsPort,
        relayPort: RELAY_PORT,
        lastError,
        dshInstances,
        defaultDshInstanceId,
        windowOwners: Array.from(windowOwners.entries()),
        tabCount: tabCache.size,
        attachedCount: debuggerState.size
      })
      return
    }
    if (msg.type === 'set_enabled') {
      await applyEnabledState(!!msg.enabled)
      sendResponse({ ok: true, enabled, wsConnected, wsPort })
      return
    }
    if (msg.type === 'select_instance') {
      await assignWindow(Number(msg.windowId), String(msg.dshInstanceId || ''))
      sendResponse({ ok: true, windowId: msg.windowId, dshInstanceId: msg.dshInstanceId || '' })
      return
    }
    if (msg.type === 'rescan') { // "reconnect" button
      if (enabled) { await disconnectWs({ detach: false }); await connectToDsh() }
      sendResponse({ ok: true, wsConnected, relayPort: RELAY_PORT })
      return
    }
    // Legacy no-ops (single fixed daemon port now; nothing to scan/select).
    if (msg.type === 'select_port' || msg.type === 'set_manual_port') {
      sendResponse({ ok: true, relayPort: RELAY_PORT })
      return
    }
    if (msg.type === 'detach_all') {
      watchedTabs.clear()
      await detachAllTabs()
      sendResponse({ ok: true })
      return
    }
    sendResponse({ ok: false })
  })().catch((err) => {
    sendResponse({ ok: false, error: String(err && err.message || err) })
  })
  return true
})

// Restore the persisted enabled flag and reconnect to the relay daemon.
// Runs on MV3 service-worker cold start AND on chrome.runtime.onStartup, so the
// ON/OFF toggle survives a full browser restart (chrome.storage.local backed).
async function restoreEnabledAndConnect() {
  await loadConfig()
  setBadge()
  if (enabled) {
    chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 })
    await connectToDsh()
  } else {
    await disconnectWs({ detach: true })
  }
}
chrome.runtime.onStartup.addListener(() => { restoreEnabledAndConnect().catch(() => {}) })

// Boot on service worker start
restoreEnabledAndConnect().catch(() => {})
