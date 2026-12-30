import { ShotCache, checkPreview, markScreenshot, pngSize } from './screenshot-preview.js'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { isExternalPageId, parseExternalPageId } from './external-relay-hub.js'
import { ExternalContextTracker } from './external-context-tracker.js'

export const VIEWPORT_PRESETS = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 }
}

export const DEFAULT_SCREENCAST_QUALITY = 88
export const MAX_SCREENCAST_WIDTH = 2560
export const MAX_SCREENCAST_HEIGHT = 2000
const DEFAULT_FILE_CHOOSER_TIMEOUT_MS = 120000
const MAX_UPLOAD_TOTAL_BYTES = 50 * 1024 * 1024

/**
 * AI 在没有接管任何标签页时调用 browser_act / browser_snapshot / browser_screenshot
 * 得到的提示（单状态模型，0.2.0）。不是异常，是一段可直接照做的指引。
 */
export const NO_AI_CONTROL_MESSAGE = '当前会话没有由 AI 接管的浏览器标签页（可能已被用户中断控制或关闭）。请先调用 browser_control(action="tab_list") 查看现有标签页，按用户意图使用 browser_control(action="tab_takeover", index=...) 接管目标页，或使用 browser_open 打开新页面。'

function clampInt(n, min, max, fallback) {
  const v = Math.round(Number(n))
  if (!Number.isFinite(v)) return fallback
  return Math.max(min, Math.min(max, v))
}

function clampDpr(n, fallback = 1) {
  const v = Number(n)
  if (!Number.isFinite(v) || v <= 0) return fallback
  return Math.round(Math.max(1, Math.min(2, v)) * 100) / 100
}

function sanitizeFileName(name, idx = 0) {
  const base = basename(String(name || '')).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim()
  return base || `upload-${idx + 1}.bin`
}

function stripAnsi(s) {
  return String(s || '').replace(/\x1b\[[0-9;]*m/g, '')
}

function loadPlaywright(playwrightPath) {
  const req = createRequire(import.meta.url)
  const candidates = []
  if (playwrightPath) candidates.push(playwrightPath)
  if (process.env.DSH_AI_BROWSER_PLAYWRIGHT_PATH) candidates.push(process.env.DSH_AI_BROWSER_PLAYWRIGHT_PATH)
  candidates.push('playwright-core', 'playwright')
  let lastErr = null
  for (const id of candidates) {
    try {
      const mod = req(id)
      if (mod && mod.chromium) return { mod, pkgDir: dirname(req.resolve(id + '/package.json')) }
    } catch (err) {
      lastErr = err
    }
  }
  throw new Error(`Unable to resolve playwright-core: ${lastErr ? lastErr.message : 'not found'}`)
}

function detectSystemBrowser() {
  const candidates = []
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files'
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const local = process.env.LOCALAPPDATA || ''
    candidates.push(
      { source: 'system-chrome', path: join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe') },
      { source: 'system-chrome', path: join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe') },
      ...(local ? [{ source: 'system-chrome', path: join(local, 'Google', 'Chrome', 'Application', 'chrome.exe') }] : []),
      { source: 'system-edge', path: join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
      { source: 'system-edge', path: join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe') }
    )
  } else if (process.platform === 'darwin') {
    candidates.push(
      { source: 'system-chrome', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
      { source: 'system-edge', path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
      { source: 'system-chromium', path: '/Applications/Chromium.app/Contents/MacOS/Chromium' }
    )
  } else {
    candidates.push(
      { source: 'system-chrome', path: '/usr/bin/google-chrome' },
      { source: 'system-chrome', path: '/usr/bin/google-chrome-stable' },
      { source: 'system-edge', path: '/usr/bin/microsoft-edge' },
      { source: 'system-chromium', path: '/usr/bin/chromium' },
      { source: 'system-chromium', path: '/usr/bin/chromium-browser' }
    )
  }
  for (const c of candidates) {
    if (c.path && existsSync(c.path)) return c
  }
  return null
}

export class BrowserManager {
  constructor(options = {}) {
    this.executablePath = options.executablePath || process.env.DSH_AI_BROWSER_EXECUTABLE || ''
    this.playwrightPath = options.playwrightPath || ''
    this.profileDir = options.profileDir || join(process.cwd(), 'ai-browser-profile')
    this.shotsDir = options.shotsDir || join(process.cwd(), 'ai-browser-shots')
    this.browsersDir = options.browsersDir || join(process.cwd(), 'ai-browser-browsers')
    this.uploadsDir = options.uploadsDir || join(tmpdir(), 'dsh-ai-browser-uploads')
    this.browserSource = null
    this.screencastQuality = clampInt(options.screencastQuality, 25, 95, DEFAULT_SCREENCAST_QUALITY)
    this.maxFps = clampInt(options.maxFps, 1, 30, 15)
    this.fileChooserTimeoutMs = clampInt(options.fileChooserTimeoutMs, 200, 600000, DEFAULT_FILE_CHOOSER_TIMEOUT_MS)
    /** 宿主回调：AI 丢了某个标签页的控制权（用户点中断控制 / 关闭该页）时调用，见 _notifyControlLost。 */
    this.onControlLost = typeof options.onControlLost === 'function' ? options.onControlLost : null
    /** 宿主回调：外部浏览器统一上下文通知（运行中防抖/即时 + 休眠基线 Diff）。 */
    this.onContextNotice = typeof options.onContextNotice === 'function' ? options.onContextNotice : null

    this.relayHub = null
    this._relayUnsubs = []
    /** 全局外部标签页单写锁：extPageId -> sessionId（同一时刻最多 1 个会话持有外部页 aiControlled）。 */
    this.externalLocks = new Map()
    this.contextTracker = new ExternalContextTracker({
      visibilityDebounceMs: options.visibilityDebounceMs,
      onEmit: (notice) => {
        if (typeof this.onContextNotice === 'function') {
          try { this.onContextNotice(notice) } catch {}
        }
      }
    })
    if (options.relayHub) {
      this.attachRelayHub(options.relayHub)
    }

    this.context = null
    this._launchPromise = null
    this._claimedPages = new WeakSet()
    this._nextPageSeq = 1
    this._nextFileChooserSeq = 1

    /** @type {Map<string, any>} */
    this.sessions = new Map()
    this.shots = new ShotCache()
    /** @type {Set<{ send: (obj: any) => void }>} */
    this.controlClients = new Set()
    /** @type {Map<string, any>} */
    this._pendingControlEvents = new Map()

    // Single global viewport state shared across all sessions and tabs
    this.viewportMode = options.defaultViewportMode || 'follow'
    this.followSize = { width: 960, height: 760 }
    this.dpr = clampDpr(options.dpr, 1)
    this._hasFollowSize = false
    this.viewport = this._resolveViewport()
  }

  _getSession(sessionId) {
    const sid = String(sessionId || '__default__')
    let s = this.sessions.get(sid)
    if (!s) {
      s = {
        id: sid,
        /** @type {any[]} */
        tabStates: [],
        /**
         * 会话里当前由 AI 接管的标签页 id；null = 没有任何标签页被接管（全部是自由页）。
         * 同一会话同一时刻最多一个。这是「单状态模型」的唯一状态位。
         */
        aiControlledPageId: null,
        aiBusy: false,
        aiAction: '',
        agentRunning: false,
        aiCursor: { visible: false, x: 0, y: 0, label: '', mode: 'thinking', at: 0 },
        _lastPointerAt: 0,
        _thinkingTimer: null,
        _mouseDownButton: null,
        _mouseKeepPressed: false
      }
      this.sessions.set(sid, s)
    }
    return s
  }

  _newTabState(s, pageId, opts = {}) {
    const id = pageId || `p${this._nextPageSeq++}`
    const ext = isExternalPageId(id) || opts.source === 'external'
    const parsedExt = ext ? parseExternalPageId(id) : null
    const liveTab = (ext && this.relayHub) ? this.relayHub.getTab(id) : null
    const extConnected = !!(parsedExt && this.relayHub && this.relayHub.isInstanceConnected(parsedExt.instanceId))
    const vis = liveTab ? liveTab.visibility : (extConnected ? 'CLOSED' : 'DISCONNECTED')
    const avail = !!(extConnected && liveTab && liveTab.visibility === 'VISIBLE')
    const unavailReason = !ext ? null
      : !extConnected ? 'extension_disconnected'
      : !liveTab ? 'tab_closed'
      : liveTab.visibility === 'VISIBLE' ? null
      : liveTab.visibility.toLowerCase()
    const ts = {
      pageId: id,
      source: ext ? 'external' : 'builtin',
      extInstanceId: parsedExt ? parsedExt.instanceId : null,
      extTabId: parsedExt ? parsedExt.tabId : null,
      extVisibility: ext ? vis : null,
      extAvailable: ext ? avail : true,
      extUnavailableReason: unavailReason,
      extViewport: liveTab ? { width: liveTab.width || 1280, height: liveTab.height || 800 } : { width: 1280, height: 800 },
      page: null,
      cdp: null,
      screencastActive: false,
      _screencastParams: null,
      lastFrame: null,
      clients: new Set(),
      sidebarOpen: false,
      savedUrl: liveTab ? liveTab.url : '',
      lastTitle: liveTab ? liveTab.title : '',
      _suspendTimer: null,
      _startPromise: null,
      _aiUploading: false,
      _pendingFileChooser: null,
      _uploadTempDirs: new Set()
    }
    s.tabStates.push(ts)
    return ts
  }

  _getTabState(s, pageId) {
    if (!pageId) return null
    return s.tabStates.find((t) => t.pageId === pageId) || null
  }

  /** AI 当前接管的标签页；null 表示没有（此时所有标签页都是自由页）。不改任何状态。 */
  _getAiControlledTabState(s) {
    if (!s.aiControlledPageId) return null
    return this._getTabState(s, s.aiControlledPageId)
  }

  /** 只读展示用：接管页优先，其次第一个标签页。绝不改 aiControlledPageId。 */
  _getDisplayTabState(s) {
    return this._getAiControlledTabState(s) || (s.tabStates.length > 0 ? s.tabStates[0] : null)
  }

  _discardFrame(ts) {
    clearTimeout(ts._tailTimer)
    ts._tailTimer = null
    ts._burstFrames = 0
    ts.lastFrame = null
    for (const c of ts.clients) c.discardFrame?.()
  }

  _sendFrame(ts, client) {
    const frame = ts.lastFrame
    if (!client.visible || !frame) return
    try {
      if (client.sendBinary) client.sendBinary(frame.buf)
      else client.send({ type: 'frame', data: frame.data, meta: frame.meta })
    } catch {}
  }

  async _captureStill(ts) {
    if (!ts.screencastActive || !this._hasVisibleClient(ts)) return
    if (ts.source === 'external') {
      // Repeating an active watch requests one capture from the extension.
      this._syncExternalWatch(ts, true)
      return
    }
    const { cdp, lastFrame, _screencastParams: params } = ts
    if (!cdp || !params) return
    try {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: params.quality })
      // A slower capture must never overwrite a newer frame or a replacement tab.
      if (shot.data && ts.cdp === cdp && ts._screencastParams === params &&
          ts.lastFrame === lastFrame && ts.screencastActive && this._hasVisibleClient(ts)) {
        this._publishFrame(ts, shot.data, {
          width: this.viewport.width, height: this.viewport.height, timestamp: Date.now() / 1000
        })
      }
    } catch {}
  }

  _publishFrame(ts, data, meta) {
    ts.lastFrame = { data, meta, buf: Buffer.from(data, 'base64') }
    for (const c of ts.clients) this._sendFrame(ts, c)

    // CDP can skip the final paint during a burst. A single capture must
    // never schedule a series of further captures on a static page.
    if (ts._tailTimer) {
      ts._burstFrames++
      ts._tailTimer.refresh()
      return
    }
    ts._burstFrames = 1
    ts._tailTimer = setTimeout(() => {
      ts._tailTimer = null
      if (ts._burstFrames >= 4) this._captureStill(ts)
    }, 400).unref()
  }

  _hasVisibleClient(ts) {
    for (const c of ts.clients) {
      if (c.visible) return true
    }
    return false
  }

  listAliveTabs() {
    const out = []
    for (const s of this.sessions.values()) {
      for (const ts of s.tabStates) {
        if (!this._isPageAlive(ts)) continue
        const visible = this._hasVisibleClient(ts)
        if (!visible && !s.agentRunning && !s.aiBusy) continue
        out.push({
          sessionId: s.id,
          pageId: ts.pageId,
          url: ts.page.url() || ts.savedUrl || '',
          focused: visible,
          page: ts.page
        })
      }
    }
    return out
  }

  _isPageAlive(ts) {
    return !!(this.context && ts && ts.page && !ts.page.isClosed())
  }

  getVisibleClientCount() {
    let count = 0
    for (const s of this.sessions.values()) {
      for (const ts of s.tabStates) {
        for (const c of ts.clients) {
          if (c && c.visible) count++
        }
      }
    }
    return count
  }

  getOpenSidebarCount() {
    let count = 0
    for (const s of this.sessions.values()) {
      for (const ts of s.tabStates) {
        if (ts.sidebarOpen || this._hasVisibleClient(ts)) count++
      }
    }
    return count
  }

  _resolveDpr() {
    return clampDpr(this.dpr, 1)
  }

  _computeScreencastBounds(vp = this.viewport, dpr = this._resolveDpr()) {
    const maxWidth = clampInt(Math.ceil((vp?.width || 960) * dpr), 180, MAX_SCREENCAST_WIDTH, 1600)
    const maxHeight = clampInt(Math.ceil((vp?.height || 760) * dpr), 180, MAX_SCREENCAST_HEIGHT, 1200)
    return {
      maxWidth,
      maxHeight,
      quality: this.screencastQuality
    }
  }

  _resolveViewport() {
    if (this.viewportMode === 'desktop') return { ...VIEWPORT_PRESETS.desktop }
    if (this.viewportMode === 'mobile') return { ...VIEWPORT_PRESETS.mobile }
    if (this.viewportMode === 'custom') return { ...this.viewport }
    // Sidebar visibility never resizes a page. Keep the last measured follow size.
    return {
      width: clampInt(this.followSize.width, 180, 2560, 960),
      height: clampInt(this.followSize.height, 180, 1600, 760)
    }
  }

  getState(sessionId = '__default__', pageId = null) {
    const s = this._getSession(sessionId)
    const ts = (pageId ? this._getTabState(s, pageId) : null) || this._getDisplayTabState(s)
    const isExt = !!(ts && ts.source === 'external')
    const liveExt = (isExt && this.relayHub) ? this.relayHub.getTab(ts.pageId) : null
    const extConnected = !!(isExt && ts.extInstanceId && this.relayHub && this.relayHub.isInstanceConnected(ts.extInstanceId))
    let url = 'about:blank'
    try {
      if (isExt) {
        url = (liveExt && liveExt.url) || ts.savedUrl || 'about:blank'
      } else if (this._isPageAlive(ts)) {
        url = ts.page.url() || 'about:blank'
      } else if (ts && ts.savedUrl) {
        url = ts.savedUrl
      }
    } catch {}
    const extVisibility = isExt ? (liveExt ? liveExt.visibility : (extConnected ? 'CLOSED' : 'DISCONNECTED')) : null
    const extAvailable = isExt ? !!(extConnected && liveExt && liveExt.visibility === 'VISIBLE') : true
    const extReason = !isExt ? null
      : !extConnected ? 'extension_disconnected'
      : !liveExt ? 'tab_closed'
      : liveExt.visibility === 'VISIBLE' ? null
      : liveExt.visibility.toLowerCase()
    const effectiveViewport = isExt
      ? {
          width: Math.round(Number((liveExt && liveExt.width) || (ts.extViewport && ts.extViewport.width) || 1280) || 1280),
          height: Math.round(Number((liveExt && liveExt.height) || (ts.extViewport && ts.extViewport.height) || 800) || 800)
        }
      : { ...this.viewport }
    const openSidebarCount = this.getOpenSidebarCount()
    const activeIndex = ts ? Math.max(0, s.tabStates.indexOf(ts)) : 0
    return {
      sessionId: s.id,
      pageId: ts ? ts.pageId : null,
      source: isExt ? 'external' : 'builtin',
      available: isExt ? extAvailable : true,
      unavailableReason: extReason,
      visibility: extVisibility,
      externalLockedBy: isExt ? (this.externalLocks.get(ts.pageId) || null) : null,
      /** 会话里当前由 AI 接管的标签页 id；null = 没有接管页。 */
      aiControlledPageId: s.aiControlledPageId,
      /** 兼容旧字段名：语义已对齐到 aiControlledPageId。 */
      activePageId: s.aiControlledPageId,
      /** 本条状态所属的这个标签页是否正处于 AI 接管中。 */
      aiControlled: !!(ts && ts.pageId === s.aiControlledPageId),
      running: isExt ? extAvailable : this._isPageAlive(ts),
      suspended: isExt ? !extAvailable : !!(ts && ts.savedUrl && !this._isPageAlive(ts)),
      url,
      title: isExt ? ((liveExt && liveExt.title) || ts.lastTitle || '') : (ts && ts.lastTitle ? ts.lastTitle : ''),
      tabCount: s.tabStates.length,
      activeTabIndex: activeIndex,
      viewportMode: isExt ? 'external' : this.viewportMode,
      viewport: effectiveViewport,
      dpr: this._resolveDpr(),
      degradedToDesktop: false,
      followSizeInitialized: this._hasFollowSize,
      openSidebarCount,
      aiBusy: s.aiBusy,
      aiAction: s.aiAction,
      agentRunning: s.agentRunning,
      sidebarVisible: ts ? this._hasVisibleClient(ts) : false,
      muted: isExt && liveExt && typeof liveExt.muted === 'boolean' ? liveExt.muted : (ts ? (ts.muted !== false) : true),
      clients: ts ? ts.clients.size : 0,
      browserSource: isExt ? 'external-chrome-relay' : this.browserSource,
      externalBrowsers: this.relayHub ? this.relayHub.listExternalBrowsers((pid) => this.externalLocks.get(pid) || null) : []
    }
  }

  async getStatus(sessionId = '__default__') {
    const s = this._getSession(sessionId)
    const activeTs = this._getDisplayTabState(s)
    const st = this.getState(sessionId, activeTs ? activeTs.pageId : null)
    if (activeTs && activeTs.source !== 'external' && this._isPageAlive(activeTs)) {
      st.title = await activeTs.page.title().catch(() => '')
    }
    const sidebarTabs = await Promise.all(s.tabStates.map(async (ts, idx) => {
      if (ts.source === 'external') {
        const live = this.relayHub ? this.relayHub.getTab(ts.pageId) : null
        const conn = !!(ts.extInstanceId && this.relayHub && this.relayHub.isInstanceConnected(ts.extInstanceId))
        const vis = live ? live.visibility : (conn ? 'CLOSED' : 'DISCONNECTED')
        const avail = !!(conn && live && live.visibility === 'VISIBLE')
        const reason = !conn ? 'extension_disconnected' : !live ? 'tab_closed' : (live.visibility === 'VISIBLE' ? null : live.visibility.toLowerCase())
        return {
          index: idx,
          pageId: ts.pageId,
          source: 'external',
          inSidebar: true,
          active: ts.pageId === s.aiControlledPageId,
          aiControlled: ts.pageId === s.aiControlledPageId,
          running: avail,
          available: avail,
          reason,
          visibility: vis,
          lockedBySessionId: this.externalLocks.get(ts.pageId) || null,
          url: (live && live.url) || ts.savedUrl || 'about:blank',
          title: (live && live.title) || ts.lastTitle || ''
        }
      }
      return {
        index: idx,
        pageId: ts.pageId,
        source: 'builtin',
        inSidebar: true,
        active: ts.pageId === s.aiControlledPageId,
        aiControlled: ts.pageId === s.aiControlledPageId,
        running: this._isPageAlive(ts),
        available: true,
        reason: null,
        url: this._isPageAlive(ts) ? (ts.page.url() || 'about:blank') : (ts.savedUrl || 'about:blank'),
        title: this._isPageAlive(ts) ? await ts.page.title().catch(() => '') : ''
      }
    }))

    // Merge connected external tabs not already represented in s.tabStates
    const externalBrowsers = this.relayHub
      ? this.relayHub.listExternalBrowsers((pid) => this.externalLocks.get(pid) || null)
      : []
    const inSidebarIds = new Set(sidebarTabs.map((t) => t.pageId))
    const mergedTabs = [...sidebarTabs]
    for (const br of externalBrowsers) {
      for (const et of br.tabs) {
        if (inSidebarIds.has(et.pageId)) continue
        mergedTabs.push({
          index: mergedTabs.length,
          pageId: et.pageId,
          source: 'external',
          inSidebar: false,
          active: et.pageId === s.aiControlledPageId,
          aiControlled: et.pageId === s.aiControlledPageId,
          running: et.available,
          available: et.available,
          reason: et.available ? null : String(et.visibility || '').toLowerCase(),
          visibility: et.visibility,
          lockedBySessionId: et.lockedBySessionId,
          url: et.url,
          title: et.title
        })
      }
    }

    st.tabs = mergedTabs
    st.sidebar = {
      open: !!(activeTs && (activeTs.sidebarOpen || this._hasVisibleClient(activeTs))),
      visible: !!(activeTs && this._hasVisibleClient(activeTs)),
      currentPageId: activeTs ? activeTs.pageId : null,
      source: activeTs ? (activeTs.source || 'builtin') : null,
      available: activeTs ? (activeTs.source === 'external' ? st.available : true) : false,
      reason: activeTs ? (activeTs.source === 'external' ? st.unavailableReason : null) : 'no_sidebar_tab',
      aiControlled: st.aiControlled,
      url: st.url,
      title: st.title,
      tabs: sidebarTabs
    }
    st.externalBrowsers = externalBrowsers

    if (activeTs && activeTs.source !== 'external' && this._isPageAlive(activeTs) && s.agentRunning) {
      this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, s.aiCursor.y || 90, 'browser_status · 检查状态', false, false, 'pointer').catch(() => {})
    }
    return st
  }

  _broadcastTab(ts, payload) {
    if (!ts) return
    for (const c of ts.clients) {
      try { c.send(payload) } catch {}
    }
  }

  broadcastTabState(s, ts) {
    if (!ts) return
    this._broadcastTab(ts, { type: 'state', ...this.getState(s.id, ts.pageId) })
  }

  broadcastSessionStates(sessionId) {
    const s = this._getSession(sessionId)
    for (const ts of s.tabStates) {
      this.broadcastTabState(s, ts)
    }
  }

  broadcastAllStates() {
    for (const sid of this.sessions.keys()) {
      this.broadcastSessionStates(sid)
    }
  }

  _sendControl(payload) {
    if (this.controlClients.size === 0) {
      if (payload && payload.sessionId && payload.pageId) {
        const key = `${payload.sessionId}::${payload.pageId}`
        this._pendingControlEvents.set(key, payload)
      }
      return
    }
    for (const c of this.controlClients) {
      try { c.send(payload) } catch {}
    }
  }

  setSessionSidebarDefaultOpen(sessionId, open) {
    const sid = String(sessionId || '__default__')
    if (!sid || sid === '__default__') return
    const s = this._getSession(sid)
    s.sidebarDefaultOpen = !!open
  }

  replaySessionToControlClient(client, sessionId, opts = {}) {
    const sid = String(sessionId || '')
    if (!sid || sid === '__default__' || !client) return
    const s = this.sessions.get(sid)
    const openTabs = s ? s.tabStates.filter((t) => t && t.sidebarOpen) : []
    try {
      client.send({ type: 'sync-tabs', sessionId: sid, pageIds: openTabs.map((t) => t.pageId) })
    } catch {}
    if (!s) return
    if (s.sidebarDefaultOpen !== true && !opts.forceReplay) return
    if (openTabs.length === 0) return
    const focusTs = (s.aiControlledPageId ? openTabs.find((t) => t.pageId === s.aiControlledPageId) : null) || openTabs[openTabs.length - 1]
    const preferredPageId = focusTs ? focusTs.pageId : ''
    for (const ts of openTabs) {
      try { client.send({ type: 'auto-open', sessionId: sid, pageId: ts.pageId, replay: true, preferredPageId }) } catch {}
    }
  }

  addControlClient(client) {
    this.controlClients.add(client)
    if (this._pendingControlEvents.size > 0) {
      for (const ev of this._pendingControlEvents.values()) {
        try { client.send(ev) } catch {}
      }
      this._pendingControlEvents.clear()
      return
    }
    if (client.sessionId) {
      this.replaySessionToControlClient(client, client.sessionId)
      return
    }
    // Replay sessions with sidebarDefaultOpen === true so a refreshed/remote client
    // restores all open browser tabs and focuses the active/AI-controlled page.
    for (const [sid, s] of this.sessions.entries()) {
      if (!sid || sid === '__default__') continue
      if (s.sidebarDefaultOpen !== true) continue
      this.replaySessionToControlClient(client, sid)
    }
  }

  removeControlClient(client) {
    this.controlClients.delete(client)
  }

  notifyAutoOpen(sessionId, pageId) {
    const sid = String(sessionId || '__default__')
    if (!sid || sid === '__default__') return
    const s = this._getSession(sid)
    const ts = (pageId ? this._getTabState(s, pageId) : null) || this._getDisplayTabState(s) || this._newTabState(s, pageId)
    s.sidebarDefaultOpen = true
    if (!ts.sidebarOpen) {
      ts.sidebarOpen = true
    }
    this._sendControl({ type: 'auto-open', sessionId: sid, pageId: ts.pageId })
  }

  notifyFocusTab(sessionId, pageId) {
    const sid = String(sessionId || '__default__')
    if (!sid || sid === '__default__' || !pageId) return
    this._sendControl({ type: 'focus-tab', sessionId: sid, pageId })
  }

  notifyCloseTab(sessionId, pageId) {
    const sid = String(sessionId || '__default__')
    if (!sid || sid === '__default__' || !pageId) return
    this._sendControl({ type: 'close-tab', sessionId: sid, pageId })
  }

  async setSidebarClosed(sessionId, pageId, opts = {}) {
    const sid = String(sessionId || '__default__')
    const s = this._getSession(sid)
    const ts = pageId ? this._getTabState(s, pageId) : this._getDisplayTabState(s)
    if (!ts) {
      if (opts.notifyUi && pageId) this.notifyCloseTab(sid, pageId)
      return
    }
    ts.sidebarOpen = false
    if (opts.forceClose || ts.clients.size === 0) {
      // Explicit tab close (x button or placeholder close_tab button): destroy tabState & page immediately
      await this._closeTabState(s, ts, !!opts.notifyUi, { fromUser: true })
    } else {
      this._scheduleSuspendCheck(s, ts)
    }
  }

  setAgentRunning(sessionId, running) {
    const s = this._getSession(sessionId)
    const next = !!running
    if (s.agentRunning === next) return
    s.agentRunning = next
    if (!next) {
      this.hideCursor(sessionId)
      this._releaseMouseIfHeld(s).catch(() => {})
      // Entering idle: capture baseline snapshot for focused external page
      this._captureExternalIdleBaseline(s)
    } else {
      // Waking up: flush idle baseline diff (if any) before agent executes next step
      this.flushIdleContextDiff(sessionId)
    }
    for (const ts of s.tabStates) {
      this._scheduleSuspendCheck(s, ts)
    }
    this.broadcastSessionStates(sessionId)
  }

  async emitCursor(sessionId, x, y, label, ripple = false, glideWait = false, mode = 'pointer') {
    const s = this._getSession(sessionId)
    if (!s.agentRunning) return
    const ts = this._getAiControlledTabState(s)
    if (!ts) return
    const prevX = s.aiCursor.x
    const prevY = s.aiCursor.y
    const maxW = (ts.source === 'external' && !ts.extAvailable && ts.extPlaceholderLayout && ts.extPlaceholderLayout.width)
      ? ts.extPlaceholderLayout.width
      : (ts.source === 'external' && ts.extViewport && ts.extViewport.width ? ts.extViewport.width : this.viewport.width)
    const maxH = (ts.source === 'external' && !ts.extAvailable && ts.extPlaceholderLayout && ts.extPlaceholderLayout.height)
      ? ts.extPlaceholderLayout.height
      : (ts.source === 'external' && ts.extViewport && ts.extViewport.height ? ts.extViewport.height : this.viewport.height)
    const cx = clampInt(x, 0, maxW, Math.round(maxW / 2))
    const cy = clampInt(y, 0, maxH, Math.round(maxH / 2))
    const dist = Math.hypot(cx - prevX, cy - prevY)
    if (mode === 'pointer') {
      s._lastPointerAt = Date.now()
      if (s._thinkingTimer) {
        clearTimeout(s._thinkingTimer)
        s._thinkingTimer = null
      }
    }
    s.aiCursor = { visible: true, x: cx, y: cy, label: String(label || ''), mode, at: Date.now() }
    this._broadcastTab(ts, { type: 'cursor', pageId: ts.pageId, visible: true, x: cx, y: cy, label: s.aiCursor.label, mode, ripple: !!ripple })
    const waitMs = glideWait === true ? 220 : (typeof glideWait === 'number' && glideWait > 0 ? glideWait : 0)
    if (waitMs > 0) {
      if (dist > 14 && this._isPageAlive(ts)) {
        await ts.page.waitForTimeout(waitMs)
      } else if (ts.source === 'external' && ts.clients && ts.clients.size > 0) {
        await new Promise((r) => setTimeout(r, waitMs))
      }
    }
  }

  hideCursor(sessionId) {
    const s = this._getSession(sessionId)
    if (s._thinkingTimer) {
      clearTimeout(s._thinkingTimer)
      s._thinkingTimer = null
    }
    if (!s.aiCursor.visible) return
    s.aiCursor.visible = false
    s.aiCursor.label = ''
    for (const ts of s.tabStates) {
      this._broadcastTab(ts, { type: 'cursor', visible: false, x: s.aiCursor.x, y: s.aiCursor.y, label: '', mode: 'thinking', ripple: false })
    }
  }

  emitReasoning(sessionId) {
    const s = this._getSession(sessionId)
    if (!s.agentRunning || s.aiBusy) return
    const ts = this._getAiControlledTabState(s)
    if (!ts || (ts.source !== 'external' && !this._isPageAlive(ts))) return
    const elapsed = Date.now() - s._lastPointerAt
    if (elapsed < 650) {
      if (!s._thinkingTimer) {
        s._thinkingTimer = setTimeout(() => {
          s._thinkingTimer = null
          this.emitReasoning(sessionId)
        }, 650 - elapsed)
      }
      return
    }
    const vpW = (ts.source === 'external' && !ts.extAvailable && ts.extPlaceholderLayout && ts.extPlaceholderLayout.width)
      ? ts.extPlaceholderLayout.width
      : (ts.source === 'external' && ts.extViewport && ts.extViewport.width ? ts.extViewport.width : this.viewport.width)
    const x = s.aiCursor.x || Math.round(vpW / 2)
    const y = s.aiCursor.y || 90
    s.aiCursor = { visible: true, x, y, label: 'Thinking...', mode: 'thinking', at: Date.now() }
    this._broadcastTab(ts, { type: 'cursor', pageId: ts.pageId, visible: true, x, y, label: 'Thinking...', mode: 'thinking', ripple: false })
  }

  async _applyPageViewportAndDpr(ts, target, dpr = this._resolveDpr()) {
    if (!this._isPageAlive(ts)) return
    const curVp = ts.page.viewportSize()
    if (!curVp || curVp.width !== target.width || curVp.height !== target.height) {
      await ts.page.setViewportSize(target).catch(() => {})
    }
    if (ts.cdp) {
      await ts.cdp.send('Emulation.setDeviceMetricsOverride', {
        width: target.width,
        height: target.height,
        deviceScaleFactor: dpr,
        mobile: this.viewportMode === 'mobile'
      }).catch(() => {})
    }
  }

  async _syncAllSessionsViewport(opts = {}) {
    const target = this._resolveViewport()
    const dpr = this._resolveDpr()
    const changed = target.width !== this.viewport.width || target.height !== this.viewport.height || !!opts.dprChanged || !!opts.modeChanged
    this.viewport = target
    if (changed) {
      for (const s of this.sessions.values()) {
        for (const ts of s.tabStates) {
          this._discardFrame(ts)
          if (this._isPageAlive(ts)) {
            await this._applyPageViewportAndDpr(ts, target, dpr)
            await this._syncScreencast(ts).catch(() => {})
          }
        }
      }
    }
    this.broadcastAllStates()
  }

  /**
   * Bind a WebSocket sidebar tab client to a specific pageId (or allocate a free/new tabState).
   * Returns the bound pageId.
   */
  addClient(sessionId, pageId, client, opts = {}) {
    const s = this._getSession(sessionId)
    let ts = pageId ? this._getTabState(s, pageId) : null
    if (!ts) {
      if (isExternalPageId(pageId)) {
        ts = this._newTabState(s, pageId, { source: 'external' })
        ts.muted = true
        if (this.relayHub) {
          this.relayHub.rpc(ts.pageId, 'set_muted', { muted: true }).catch(() => {})
        }
      } else if (opts.newTab) {
        ts = this._newTabState(s)
      } else {
        // Reuse an unbound tabState if one exists (e.g. first manual open), otherwise mint a new tabState
        ts = s.tabStates.find((t) => t.source !== 'external' && t.clients.size === 0 && !t.sidebarOpen)
          || (pageId ? this._newTabState(s, pageId) : this._newTabState(s))
      }
    }
    client.pageId = ts.pageId
    ts.clients.add(client)
    if (client.visible) {
      ts.sidebarOpen = true
      if (s.sidebarDefaultOpen === undefined) s.sidebarDefaultOpen = true
    }
    this._scheduleSuspendCheck(s, ts)
    this._sendFrame(ts, client)
    if (ts.source === 'external') {
      this._refreshExternalTabState(ts)
      this._syncExternalWatch(ts)
    } else {
      this._syncScreencast(ts).catch(() => {})
    }
    return ts.pageId
  }

  removeClient(sessionId, client) {
    const s = this._getSession(sessionId)
    const ts = this._getTabState(s, client.pageId)
    if (!ts) return
    ts.clients.delete(client)
    this._scheduleSuspendCheck(s, ts)
    this._syncScreencast(ts).catch(() => {})
  }

  setClientVisible(sessionId, client, visible) {
    const s = this._getSession(sessionId)
    const ts = this._getTabState(s, client.pageId)
    if (!ts) return
    const wasVisible = client.visible
    client.visible = !!visible
    if (!visible) client.discardFrame?.()
    if (client.visible) ts.sidebarOpen = true
    this._scheduleSuspendCheck(s, ts)
    if (!wasVisible && visible) this._sendFrame(ts, client)
    if (ts.source === 'external') {
      this._refreshExternalTabState(ts)
      this._syncExternalWatch(ts)
    } else {
      this._syncScreencast(ts).catch(() => {})
    }
  }

  _scheduleSuspendCheck(s, ts) {
    if (!ts || ts.source === 'external') return
    if (s.agentRunning || s.aiBusy || this._hasVisibleClient(ts)) {
      if (ts._suspendTimer) {
        clearTimeout(ts._suspendTimer)
        ts._suspendTimer = null
      }
      return
    }
    if (!this._isPageAlive(ts)) return
    if (!ts._suspendTimer) {
      ts._suspendTimer = setTimeout(() => {
        ts._suspendTimer = null
        this._suspendTab(s.id, ts.pageId).catch(() => {})
      }, 3000)
    }
  }

  async _suspendTab(sessionId, pageId) {
    const s = this._getSession(sessionId)
    const ts = this._getTabState(s, pageId)
    if (!ts || s.agentRunning || s.aiBusy || this._hasVisibleClient(ts)) return
    if (this._isPageAlive(ts)) {
      try {
        const cur = ts.page.url()
        if (cur && cur !== 'about:blank') ts.savedUrl = cur
      } catch {}
    }
    this._clearPendingFileChooser(ts, { notify: true, reason: 'suspended' })
    this._cleanupTabUploadTempDirs(ts)
    ts.screencastActive = false
    ts._screencastParams = null
    this._discardFrame(ts)
    const p = ts.page
    ts.page = null
    ts.cdp = null
    if (p && !p.isClosed()) {
      try { await p.close() } catch {}
    }
    this.broadcastTabState(s, ts)
    this._maybeCloseEmptyContext().catch(() => {})
  }

  async _maybeCloseEmptyContext() {
    for (const s of this.sessions.values()) {
      for (const ts of s.tabStates) {
        if (this._isPageAlive(ts)) return
      }
    }
    if (this.context) {
      const ctx = this.context
      this.context = null
      try { await ctx.close() } catch {}
    }
  }

  async _ensureContext() {
    if (this.context) return this.context
    if (this._launchPromise) return this._launchPromise
    this._launchPromise = this._launch().finally(() => {
      this._launchPromise = null
    })
    return this._launchPromise
  }

  async resolveBrowserLaunch({ allowInstall = true } = {}) {
    if (this.executablePath && existsSync(this.executablePath)) {
      const source = process.env.DSH_AI_BROWSER_EXECUTABLE === this.executablePath ? 'env' : 'config'
      this.browserSource = source
      return { executablePath: this.executablePath, source }
    }
    const { mod: pw, pkgDir } = loadPlaywright(this.playwrightPath)
    // Check default Playwright cache or previously auto-installed browsersDir first (without mutating global env)
    const prevBrowsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH
    try {
      if (existsSync(this.browsersDir) && !prevBrowsersPath) {
        process.env.PLAYWRIGHT_BROWSERS_PATH = this.browsersDir
      }
      const cached = pw.chromium.executablePath()
      if (cached && existsSync(cached)) {
        this.browserSource = 'playwright-cache'
        return { executablePath: cached, source: 'playwright-cache' }
      }
    } catch {} finally {
      if (prevBrowsersPath === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH
      else process.env.PLAYWRIGHT_BROWSERS_PATH = prevBrowsersPath
    }
    // Check system-installed Chrome / Edge / Chromium (zero download)
    const sys = detectSystemBrowser()
    if (sys) {
      this.browserSource = sys.source
      return { executablePath: sys.path, source: sys.source }
    }
    if (!allowInstall) {
      return { executablePath: null, source: null }
    }
    // Fallback: auto-install Playwright Chromium into browsersDir
    mkdirSync(this.browsersDir, { recursive: true })
    const cliPath = join(pkgDir, 'cli.js')
    if (!existsSync(cliPath)) {
      throw new Error('No browser executable found and playwright-core cli.js is missing')
    }
    await new Promise((res, rej) => {
      execFile(process.execPath, [cliPath, 'install', 'chromium'], {
        env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: this.browsersDir },
        timeout: 300000
      }, (err, _stdout, stderr) => {
        if (err) rej(new Error(`Auto-installing Chromium failed: ${stripAnsi(stderr || err.message)}`))
        else res()
      })
    })
    let installed = null
    const prevAfter = process.env.PLAYWRIGHT_BROWSERS_PATH
    try {
      process.env.PLAYWRIGHT_BROWSERS_PATH = this.browsersDir
      installed = pw.chromium.executablePath()
    } finally {
      if (prevAfter === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH
      else process.env.PLAYWRIGHT_BROWSERS_PATH = prevAfter
    }
    if (!installed || !existsSync(installed)) {
      throw new Error('Chromium auto-install completed but executable was not found')
    }
    this.browserSource = 'auto-installed'
    return { executablePath: installed, source: 'auto-installed' }
  }

  async _launch() {
    const { mod: pw } = loadPlaywright(this.playwrightPath)
    mkdirSync(this.profileDir, { recursive: true })
    mkdirSync(this.shotsDir, { recursive: true })

    const resolved = await this.resolveBrowserLaunch({ allowInstall: true })
    const launchOpts = {
      headless: true,
      viewport: this._resolveViewport(),
      deviceScaleFactor: this._resolveDpr(),
      ignoreHTTPSErrors: true,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-first-run',
        '--no-default-browser-check',
        '--force-device-scale-factor=2'
      ]
    }
    if (resolved && resolved.executablePath && existsSync(resolved.executablePath)) {
      launchOpts.executablePath = resolved.executablePath
    }

    this.context = await pw.chromium.launchPersistentContext(this.profileDir, launchOpts)
    return this.context
  }

  async ensureStarted(sessionId = '__default__', opts = {}) {
    const s = this._getSession(sessionId)
    const ts = (opts.pageId ? this._getTabState(s, opts.pageId) : null)
      || this._getAiControlledTabState(s)
      || this._newTabState(s, opts.pageId)
    if (ts._suspendTimer) {
      clearTimeout(ts._suspendTimer)
      ts._suspendTimer = null
    }
    if (this._isPageAlive(ts)) {
      return ts.page
    }
    if (ts._startPromise) return ts._startPromise
    ts._startPromise = (async () => {
      const ctx = await this._ensureContext()
      const unclaimed = ctx.pages().find((p) => !p.isClosed() && !this._claimedPages.has(p))
      const page = unclaimed || await ctx.newPage()
      this._claimedPages.add(page)
      ts.page = page
      await this._attachPage(s, ts, page)
      if (!opts.skipRestoreUrl && ts.savedUrl && ts.savedUrl !== 'about:blank') {
        await page.goto(ts.savedUrl, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {})
      }
      return page
    })().finally(() => {
      ts._startPromise = null
    })
    return ts._startPromise
  }

  _setupPageListeners(s, ts, p) {
    // 标题跟着页面走：标签页标题区要显示真实网页标题。
    const refreshTitle = () => {
      if (p !== ts.page) return
      Promise.resolve(p.title()).then((t) => {
        const next = String(t || '')
        if (p === ts.page && ts.lastTitle !== next) {
          ts.lastTitle = next
          this.broadcastTabState(s, ts)
        }
      }).catch(() => {})
    }
    p.on('framenavigated', (frame) => {
      if (p === ts.page && frame === p.mainFrame()) {
        refreshTitle()
        this.broadcastTabState(s, ts)
      }
    })
    p.on('load', () => {
      if (p === ts.page) {
        refreshTitle()
        this.broadcastTabState(s, ts)
      }
    })
    p.on('popup', async (popupPage) => {
      try {
        this._claimedPages.add(popupPage)
        const childTs = this._newTabState(s)
        childTs.page = popupPage
        childTs.sidebarOpen = true
        s.aiControlledPageId = childTs.pageId
        await this._attachPage(s, childTs, popupPage)
        this.notifyAutoOpen(s.id, childTs.pageId)
      } catch {}
    })
    p.on('dialog', async (dialog) => {
      try {
        const rule = Array.isArray(s.pendingDialog) && s.pendingDialog.length > 0 ? s.pendingDialog.shift() : null
        if (rule) {
          if (rule.accept !== false) {
            await dialog.accept(rule.promptText !== undefined ? String(rule.promptText) : undefined)
          } else {
            await dialog.dismiss()
          }
        } else if (dialog.type() === 'alert') {
          await dialog.accept()
        } else {
          await dialog.dismiss()
        }
      } catch {}
    })
    p.on('filechooser', async (fileChooser) => {
      try {
        if (p !== ts.page) return
        if (ts._aiUploading) return
        this._clearPendingFileChooser(ts, { notify: true, reason: 'replaced' })
        const requestId = `fc_${Date.now()}_${this._nextFileChooserSeq++}`
        const multiple = typeof fileChooser.isMultiple === 'function' ? !!fileChooser.isMultiple() : false
        let accept = ''
        try {
          const el = fileChooser.element()
          if (el && typeof el.getAttribute === 'function') {
            accept = String((await el.getAttribute('accept')) || '')
          }
        } catch {}
        if (ts.clients.size === 0) return
        const timer = setTimeout(() => {
          if (ts._pendingFileChooser && ts._pendingFileChooser.requestId === requestId) {
            this._clearPendingFileChooser(ts, { notify: true, reason: 'timeout' })
          }
        }, this.fileChooserTimeoutMs)
        ts._pendingFileChooser = { requestId, fileChooser, multiple, accept, timer, createdAt: Date.now() }
        this._broadcastTab(ts, {
          type: 'filechooser',
          requestId,
          pageId: ts.pageId,
          multiple,
          accept
        })
      } catch {}
    })
    p.on('close', () => {
      if (p !== ts.page) return
      this._clearPendingFileChooser(ts, { notify: true, reason: 'closed' })
      this._cleanupTabUploadTempDirs(ts)
      ts.page = null
      ts.cdp = null
      ts.screencastActive = false
      ts._screencastParams = null
      this.broadcastTabState(s, ts)
    })
    p.on('crash', () => {
      if (p !== ts.page) return
      this._clearPendingFileChooser(ts, { notify: true, reason: 'crashed' })
      this._cleanupTabUploadTempDirs(ts)
      ts.page = null
      ts.cdp = null
      ts.screencastActive = false
      ts._screencastParams = null
      this.broadcastTabState(s, ts)
    })
  }

  async _attachPage(s, ts, p) {
    if (!p || p.isClosed()) return
    if (ts.cdp && ts.screencastActive) {
      ts.screencastActive = false
      ts._screencastParams = null
      try { await ts.cdp.send('Page.stopScreencast') } catch {}
    }
    ts.page = p
    if (!p.__dshListenersAttached) {
      p.__dshListenersAttached = true
      this._setupPageListeners(s, ts, p)
    }
    const targetVp = this._resolveViewport()
    this.viewport = targetVp
    ts.cdp = await this.context.newCDPSession(p)
    await this._applyPageViewportAndDpr(ts, targetVp, this._resolveDpr())
    const cdp = ts.cdp
    cdp.on('Page.screencastFrame', (ev) => {
      // Acknowledge Chrome independently of viewers. Even the last frame of a
      // burst must reach the cache; each viewer controls its own output rate.
      cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {})
      if (ts.cdp !== cdp) return
      this._publishFrame(ts, ev.data, {
        width: ev.metadata?.deviceWidth || this.viewport.width,
        height: ev.metadata?.deviceHeight || this.viewport.height,
        timestamp: ev.metadata?.timestamp || Date.now() / 1000
      })
    })

    this.broadcastTabState(s, ts)
    await this._syncScreencast(ts)
  }

  async _syncScreencast(ts) {
    if (!ts) return
    if (ts.source === 'external') {
      this._syncExternalWatch(ts)
      return
    }
    if (!ts.cdp || !this._isPageAlive(ts)) return
    const want = this._hasVisibleClient(ts)
    const params = this._computeScreencastBounds(this.viewport, this._resolveDpr())
    if (want) {
      const prev = ts._screencastParams
      const sameParams = !!(
        ts.screencastActive &&
        prev &&
        prev.maxWidth === params.maxWidth &&
        prev.maxHeight === params.maxHeight &&
        prev.quality === params.quality
      )
      if (sameParams) return
      if (ts.screencastActive) {
        ts.screencastActive = false
        ts._screencastParams = null
        try { await ts.cdp.send('Page.stopScreencast') } catch {}
      }
      ts.screencastActive = true
      try {
        await ts.cdp.send('Page.startScreencast', {
          format: 'jpeg',
          quality: params.quality,
          maxWidth: params.maxWidth,
          maxHeight: params.maxHeight,
          everyNthFrame: 1
        })
        ts._screencastParams = params
        // A static page may not repaint on start or resume.
        const previous = ts.lastFrame
        setTimeout(() => {
          if (ts._screencastParams === params && ts.lastFrame === previous) this._captureStill(ts)
        }, 500).unref()
      } catch {
        ts.screencastActive = false
        ts._screencastParams = null
      }
    } else if (!want && ts.screencastActive) {
      ts.screencastActive = false
      ts._screencastParams = null
      try { await ts.cdp.send('Page.stopScreencast') } catch {}
    }
  }

  _clearPendingFileChooser(ts, { notify = false, reason = 'cancelled' } = {}) {
    if (!ts || !ts._pendingFileChooser) return
    const pending = ts._pendingFileChooser
    ts._pendingFileChooser = null
    if (pending.timer) {
      clearTimeout(pending.timer)
      pending.timer = null
    }
    if (notify) {
      this._broadcastTab(ts, {
        type: 'filechooser-closed',
        requestId: pending.requestId,
        pageId: ts.pageId,
        cancelled: true,
        reason
      })
    }
  }

  _cleanupTabUploadTempDirs(ts) {
    if (!ts || !ts._uploadTempDirs || ts._uploadTempDirs.size === 0) return
    for (const dir of Array.from(ts._uploadTempDirs)) {
      try { rmSync(dir, { recursive: true, force: true }) } catch {}
      ts._uploadTempDirs.delete(dir)
    }
  }

  async resolveFileChooser(sessionId, pageId, requestId, files = []) {
    const s = this._getSession(sessionId)
    const ts = this._getTabState(s, pageId)
    if (!ts || !ts._pendingFileChooser) {
      return { ok: false, error: 'No pending file chooser for this tab' }
    }
    if (requestId && ts._pendingFileChooser.requestId !== requestId) {
      return { ok: false, error: 'File chooser request expired or mismatched' }
    }
    const pending = ts._pendingFileChooser
    ts._pendingFileChooser = null
    if (pending.timer) {
      clearTimeout(pending.timer)
      pending.timer = null
    }
    if (!Array.isArray(files) || files.length === 0) {
      this._broadcastTab(ts, {
        type: 'filechooser-closed',
        requestId: pending.requestId,
        pageId: ts.pageId,
        cancelled: true,
        reason: 'empty'
      })
      return { ok: true, cancelled: true, count: 0 }
    }
    const reqDir = join(this.uploadsDir, `${ts.pageId}-${pending.requestId}`)
    mkdirSync(reqDir, { recursive: true })
    ts._uploadTempDirs.add(reqDir)
    const writtenPaths = []
    let totalBytes = 0
    const usedNames = new Set()
    try {
      for (let idx = 0; idx < files.length; idx++) {
        const item = files[idx]
        if (!item || typeof item !== 'object') continue
        let rawName = sanitizeFileName(item.name, idx)
        if (usedNames.has(rawName)) {
          rawName = `${idx + 1}-${rawName}`
        }
        usedNames.add(rawName)
        const b64 = String(item.dataBase64 || '')
        const buf = Buffer.from(b64, 'base64')
        totalBytes += buf.length
        if (totalBytes > MAX_UPLOAD_TOTAL_BYTES) {
          throw new Error(`Uploaded files exceed limit (${Math.round(MAX_UPLOAD_TOTAL_BYTES / (1024 * 1024))} MB)`)
        }
        const outPath = join(reqDir, rawName)
        writeFileSync(outPath, buf)
        writtenPaths.push(outPath)
      }
      if (writtenPaths.length === 0) {
        this._broadcastTab(ts, {
          type: 'filechooser-closed',
          requestId: pending.requestId,
          pageId: ts.pageId,
          cancelled: true,
          reason: 'empty'
        })
        return { ok: true, cancelled: true, count: 0 }
      }
      await pending.fileChooser.setFiles(writtenPaths)
      this._broadcastTab(ts, {
        type: 'filechooser-closed',
        requestId: pending.requestId,
        pageId: ts.pageId,
        ok: true,
        count: writtenPaths.length
      })
      return { ok: true, count: writtenPaths.length, files: writtenPaths.map((fp) => basename(fp)) }
    } catch (err) {
      try { rmSync(reqDir, { recursive: true, force: true }) } catch {}
      ts._uploadTempDirs.delete(reqDir)
      const msg = stripAnsi((err && err.message) || err)
      this._broadcastTab(ts, {
        type: 'filechooser-closed',
        requestId: pending.requestId,
        pageId: ts.pageId,
        ok: false,
        error: msg
      })
      throw new Error(msg)
    }
  }

  async cancelFileChooser(sessionId, pageId, requestId) {
    const s = this._getSession(sessionId)
    const ts = this._getTabState(s, pageId)
    if (!ts || !ts._pendingFileChooser) {
      return { ok: true, cancelled: false }
    }
    if (requestId && ts._pendingFileChooser.requestId !== requestId) {
      return { ok: false, error: 'File chooser request mismatch' }
    }
    this._clearPendingFileChooser(ts, { notify: true, reason: 'cancelled' })
    return { ok: true, cancelled: true }
  }

  async _closeTabState(s, ts, notifyUi = true, opts = {}) {
    if (!ts) return
    const wasControlled = s.aiControlledPageId === ts.pageId
    if (ts.source === 'external') {
      // Closing a DSH sidebar placeholder for an external tab NEVER closes the user's real Chrome tab.
      const lostTitle = ts.lastTitle || ''
      const lostUrl = ts.savedUrl || ''
      if (this.relayHub) {
        this.relayHub.setWatch(ts.pageId, false)
      }
      this._releaseExternalLock(ts.pageId, s.id)
      ts.sidebarOpen = false
      ts.screencastActive = false
      this._discardFrame(ts)
      const idx = s.tabStates.indexOf(ts)
      if (idx !== -1) s.tabStates.splice(idx, 1)
      if (wasControlled) {
        s.aiControlledPageId = null
        if (opts && opts.fromUser) {
          this.contextTracker.recordEvent(s.id, {
            kind: 'revoked',
            pageId: ts.pageId,
            title: lostTitle,
            url: lostUrl,
            running: !!s.agentRunning,
            at: Date.now()
          })
        } else {
          this.contextTracker.clearBaseline(s.id)
        }
      }
      if (notifyUi) this.notifyCloseTab(s.id, ts.pageId)
      this.broadcastSessionStates(s.id)
      return
    }
    // 关闭前先记下标题与地址：用户关闭 AI 接管页时要靠它们写通知文案。
    let lostTitle = ''
    let lostUrl = ts.savedUrl || ''
    try {
      if (this._isPageAlive(ts)) {
        lostTitle = await ts.page.title().catch(() => '')
        lostUrl = ts.page.url() || lostUrl
      }
    } catch {}
    if (ts._suspendTimer) {
      clearTimeout(ts._suspendTimer)
      ts._suspendTimer = null
    }
    this._clearPendingFileChooser(ts, { notify: true, reason: 'closed' })
    this._cleanupTabUploadTempDirs(ts)
    ts.savedUrl = ''
    ts.sidebarOpen = false
    ts.screencastActive = false
    ts._screencastParams = null
    this._discardFrame(ts)
    const p = ts.page
    ts.page = null
    ts.cdp = null
    if (p && !p.isClosed()) {
      try { await p.close() } catch {}
    }
    const idx = s.tabStates.indexOf(ts)
    if (idx !== -1) s.tabStates.splice(idx, 1)
    // 关闭的正是 AI 接管页：接管权归 null，绝不自动转给相邻标签页。
    if (wasControlled) s.aiControlledPageId = null
    if (notifyUi) this.notifyCloseTab(s.id, ts.pageId)
    if (wasControlled && opts && opts.fromUser) {
      this._notifyControlLost(s, ts.pageId, lostTitle, lostUrl, 'closed')
    }
    this.broadcastSessionStates(s.id)
    await this._maybeCloseEmptyContext()
  }

  /**
   * 把「AI 丢了某个标签页的控制权」告诉宿主（index.js 负责注入上下文）。
   * reason: 'revoked' 用户点了中断控制 / 'closed' 用户关闭了该标签页。
   */
  _notifyControlLost(s, pageId, title, url, reason) {
    if (typeof this.onControlLost !== 'function') return
    try {
      this.onControlLost({
        sessionId: s.id,
        pageId,
        title: String(title || ''),
        url: String(url || ''),
        running: !!s.agentRunning,
        reason
      })
    } catch {}
  }

  async manageTabs(sessionId, action, index, pageId) {
    const s = this._getSession(sessionId)
    if (action === 'list') {
      await this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, 24, 'browser_control · tab_list', false, false, 'pointer')
      return this.getStatus(sessionId)
    }
    if (action === 'new') {
      const ctx = await this._ensureContext()
      const ts = this._newTabState(s)
      ts.sidebarOpen = true
      // AI 新开页面：自动接管新页；此前接管着的旧页自动退回自由页。
      s.aiControlledPageId = ts.pageId
      const np = await ctx.newPage()
      this._claimedPages.add(np)
      ts.page = np
      await this._attachPage(s, ts, np)
      this.notifyAutoOpen(sessionId, ts.pageId)
      await this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, 24, 'browser_control · tab_new', false, false, 'pointer')
      return this.getStatus(sessionId)
    }
    if (action === 'switch' || action === 'takeover') {
      // 接管一个已有标签页（内置页或外部真实浏览器页 ext:<instanceId>:<chromeTabId>）。
      let targetPageId = pageId ? String(pageId) : ''
      if (!targetPageId && index !== undefined && index !== null) {
        const stNow = await this.getStatus(sessionId)
        const idxClamped = clampInt(index, 0, Math.max(0, stNow.tabs.length - 1), 0)
        const picked = stNow.tabs[idxClamped]
        if (picked) targetPageId = picked.pageId
      }

      if (isExternalPageId(targetPageId)) {
        const live = this.relayHub ? this.relayHub.getTab(targetPageId) : null
        const parsed = parseExternalPageId(targetPageId)
        const connected = !!(parsed && this.relayHub && this.relayHub.isInstanceConnected(parsed.instanceId))
        if (!connected) {
          const err = new Error(`External browser extension for ${targetPageId} is not connected`)
          err.code = 'EXTENSION_DISCONNECTED'
          throw err
        }
        if (!live) {
          const err = new Error(`External tab ${targetPageId} not found or already closed`)
          err.code = 'TAB_CLOSED'
          throw err
        }
        // Global single-write lock across all DSH sessions
        const holder = this.externalLocks.get(targetPageId)
        if (holder && holder !== s.id) {
          return {
            ok: false,
            errorCode: 'EXTERNAL_TAB_LOCKED',
            lockedBySessionId: holder,
            pageId: targetPageId,
            message: `外部真实浏览器标签页 ${targetPageId} 正被另一个 DSH 会话（${holder}）接管中。同一时刻仅允许 1 个会话持有该标签页的控制权。`
          }
        }
        this._acquireExternalLock(targetPageId, s.id)
        if (s.aiControlledPageId && s.aiControlledPageId !== targetPageId && isExternalPageId(s.aiControlledPageId)) {
          this._releaseExternalLock(s.aiControlledPageId, s.id)
        }
        let target = this._getTabState(s, targetPageId)
        if (!target) {
          target = this._newTabState(s, targetPageId, { source: 'external' })
        }
        target.sidebarOpen = true
        s.aiControlledPageId = target.pageId
        this.contextTracker.clearConsumedForPage(s.id, target.pageId)
        if (!s.agentRunning) {
          this._captureExternalIdleBaseline(s)
        }
        this.notifyAutoOpen(sessionId, target.pageId)
        this.notifyFocusTab(sessionId, target.pageId)
        this._syncExternalWatch(target)
        this.broadcastSessionStates(sessionId)
        return this.getStatus(sessionId)
      }

      // Builtin tab switch/takeover
      let target = null
      let idx = -1
      if (targetPageId) {
        target = this._getTabState(s, targetPageId)
        idx = target ? s.tabStates.indexOf(target) : -1
      } else {
        idx = clampInt(index, 0, Math.max(0, s.tabStates.length - 1), 0)
        target = s.tabStates[idx]
      }
      if (!target) throw new Error(`Tab ${pageId ? ('pageId ' + pageId) : ('index ' + index)} not found`)
      if (s.aiControlledPageId && s.aiControlledPageId !== target.pageId && isExternalPageId(s.aiControlledPageId)) {
        this._releaseExternalLock(s.aiControlledPageId, s.id)
        this.contextTracker.clearBaseline(s.id)
      }
      s.aiControlledPageId = target.pageId
      await this.ensureStarted(sessionId, { pageId: target.pageId })
      this.notifyFocusTab(sessionId, target.pageId)
      this.broadcastSessionStates(sessionId)
      await this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, 24, `browser_control · tab_${action} #${idx}`, false, false, 'pointer')
      return this.getStatus(sessionId)
    }
    if (action === 'close') {
      let target = null
      if (pageId) {
        target = this._getTabState(s, pageId)
      } else if (index != null) {
        const idx = clampInt(index, 0, Math.max(0, s.tabStates.length - 1), 0)
        target = s.tabStates[idx]
      } else {
        target = this._getAiControlledTabState(s) || this._getDisplayTabState(s)
      }
      if (!target) throw new Error(`Tab ${pageId ? ('pageId ' + pageId) : ('index ' + index)} not found`)
      const wasExternal = target.source === 'external'
      if (!wasExternal) {
        await this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, 24, 'browser_control · tab_close', false, false, 'pointer')
      }
      if (s.tabStates.length <= 1) {
        await this.closeSession(sessionId)
        return { closed: true, tabs: [], ...(wasExternal ? { externalClosedPlaceholderOnly: true } : {}) }
      }
      await this._closeTabState(s, target, true)
      if (s.aiControlledPageId) this.notifyFocusTab(sessionId, s.aiControlledPageId)
      const stAfterClose = await this.getStatus(sessionId)
      return wasExternal ? { ...stAfterClose, externalClosedPlaceholderOnly: true } : stAfterClose
    }
    throw new Error(`Unsupported tab action: ${action}`)
  }

  async setViewportMode(mode, customSize, opts = {}) {
    if (opts.client && opts.client.visible === false) {
      return { ...this.viewport, mode: this.viewportMode, dpr: this._resolveDpr(), degradedToDesktop: false, ignored: 'hidden-client' }
    }
    const prevMode = this.viewportMode
    if (mode === 'desktop' || mode === 'mobile' || mode === 'follow') {
      this.viewportMode = mode
    }
    const modeChanged = this.viewportMode !== prevMode
    const rawDpr = opts.dpr !== undefined ? opts.dpr : (customSize && customSize.dpr !== undefined ? customSize.dpr : undefined)
    let dprChanged = false
    if (rawDpr !== undefined && rawDpr !== null && Number.isFinite(Number(rawDpr)) && Number(rawDpr) > 0) {
      const nextDpr = clampDpr(rawDpr, this.dpr)
      if (nextDpr !== this.dpr) {
        this.dpr = nextDpr
        dprChanged = true
      }
    }
    if (customSize && customSize.width && customSize.height) {
      const w = clampInt(customSize.width, 180, 2560, this.viewport.width)
      const h = clampInt(customSize.height, 180, 1600, this.viewport.height)
      if (this.viewportMode === 'follow') {
        if (!opts.initOnly || !this._hasFollowSize || this.getVisibleClientCount() <= 1) {
          this.followSize = { width: w, height: h }
          this._hasFollowSize = true
        }
      } else if (mode === 'custom') {
        this.viewportMode = 'custom'
        this.viewport = { width: w, height: h }
      }
    }
    await this._syncAllSessionsViewport({ dprChanged, modeChanged })
    return {
      ...this.viewport,
      mode: this.viewportMode,
      dpr: this._resolveDpr(),
      degradedToDesktop: false
    }
  }

  async manageControl(sessionId, action, opts = {}) {
    const s = this._getSession(sessionId)
    const activeTs = this._getDisplayTabState(s)
    const act = String(action || '').trim()
    if (act === 'close') {
      return this.closeSession(sessionId)
    }
    if (act === 'viewport') {
      if (activeTs && activeTs.source === 'external') {
        return {
          ok: false,
          errorCode: 'EXTERNAL_VIEWPORT_LOCKED',
          message: '外部真实浏览器标签页不允许修改视口模式或缩放用户真实 Chrome 窗口，已按真实窗口原始宽高比预览。',
          viewport: activeTs.extViewport || { width: 1280, height: 800 },
          mode: 'external'
        }
      }
      const vp = opts.viewport
      const customSize = (opts.width && opts.height) ? { width: opts.width, height: opts.height } : null
      const mode = customSize ? 'custom' : vp
      if (!mode) throw new Error('viewport ("follow" | "desktop" | "mobile") or width/height is required')
      if (this._isPageAlive(activeTs)) {
        await this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, 24, `browser_control · 视图 ${mode}`, false, false, 'pointer')
      }
      const res = await this.setViewportMode(mode, customSize)
      return { ...res, openSidebarCount: this.getOpenSidebarCount() }
    }
    const tabMap = {
      tab_list: 'list',
      list: 'list',
      tab_new: 'new',
      new: 'new',
      tab_switch: 'switch',
      switch: 'switch',
      tab_takeover: 'takeover',
      takeover: 'takeover',
      tab_close: 'close',
      close_tab: 'close'
    }
    if (tabMap[act]) {
      return this.manageTabs(sessionId, tabMap[act], opts.index, opts.pageId)
    }
    throw new Error(`Unsupported control action: ${action}`)
  }

  async _releaseMouseIfHeld(s, pageOverride = null) {
    const btn = s && s._mouseDownButton
    if (!btn) return null
    s._mouseDownButton = null
    s._mouseKeepPressed = false
    const ts = this._getAiControlledTabState(s)
    const p = pageOverride || (this._isPageAlive(ts) ? ts.page : null)
    if (p && !p.isClosed()) {
      await p.mouse.up({ button: btn }).catch(() => {})
    }
    return btn
  }

  /**
   * 用户收回 AI 对某个标签页的控制权（点「中断控制」）。
   * 只有点中的正是当前 AI 接管的标签页时才生效；别的标签页本来就是自由页。
   */
  async revokeControl(sessionId, pageId) {
    const s = this._getSession(sessionId)
    const ts = pageId ? this._getTabState(s, pageId) : this._getAiControlledTabState(s)
    if (!ts || s.aiControlledPageId !== ts.pageId) {
      this.broadcastSessionStates(sessionId)
      return { revoked: false, aiControlledPageId: s.aiControlledPageId }
    }
    if (ts.source === 'external') {
      const live = this.relayHub ? this.relayHub.getTab(ts.pageId) : null
      const title = (live && live.title) || ts.lastTitle || ''
      const url = (live && live.url) || ts.savedUrl || ''
      // Record revoked BEFORE clearing aiControlledPageId (which freezes idle baseline if idle, or emits immediately if running)
      this.contextTracker.recordEvent(s.id, {
        kind: 'revoked',
        pageId: ts.pageId,
        title,
        url,
        running: !!s.agentRunning,
        at: Date.now()
      })
      s.aiControlledPageId = null
      this._releaseExternalLock(ts.pageId, s.id)
      this.hideCursor(sessionId)
      this.broadcastSessionStates(sessionId)
      return { revoked: true, aiControlledPageId: null, source: 'external' }
    }
    let title = ''
    let url = ts.savedUrl || ''
    try {
      if (this._isPageAlive(ts)) {
        title = await ts.page.title().catch(() => '')
        url = ts.page.url() || url
      }
    } catch {}
    s.aiControlledPageId = null
    this.hideCursor(sessionId)
    await this._releaseMouseIfHeld(s, this._isPageAlive(ts) ? ts.page : null).catch(() => {})
    this.broadcastSessionStates(sessionId)
    this._notifyControlLost(s, ts.pageId, title, url, 'revoked')
    return { revoked: true, aiControlledPageId: null }
  }

  async handleInput(sessionId, pageId, msg) {
    const s = this._getSession(sessionId)
    // 人能不能操作这个标签页：只有「不是 AI 接管中的那一页」才直接可操作。
    const targetTs = this._getTabState(s, pageId)
    if (!targetTs) return
    if (s.aiControlledPageId === targetTs.pageId) return
    if (targetTs.source === 'external') {
      const live = this.relayHub ? this.relayHub.getTab(targetTs.pageId) : null
      if (!live || live.visibility !== 'VISIBLE') return
      await this.relayHub.rpc(targetTs.pageId, 'input', {
        kind: msg.kind,
        eventType: msg.eventType,
        x: msg.x,
        y: msg.y,
        button: msg.button || 'left',
        clickCount: msg.clickCount,
        modifiers: msg.modifiers || 0,
        deltaX: msg.deltaX,
        deltaY: msg.deltaY,
        key: msg.key,
        code: msg.code,
        text: msg.text,
        keyCode: msg.keyCode
      }).catch(() => {})
      return
    }
    const page = await this.ensureStarted(sessionId, { pageId, fromUi: true })
    const ts = this._getTabState(s, pageId) || targetTs
    if (!ts || !ts.cdp || page.isClosed()) return
    const kind = msg.kind
    try {
      if (kind === 'mouse') {
        const x = clampInt(msg.x, 0, this.viewport.width, 0)
        const y = clampInt(msg.y, 0, this.viewport.height, 0)
        await ts.cdp.send('Input.dispatchMouseEvent', {
          type: msg.eventType,
          x,
          y,
          button: msg.button || 'left',
          clickCount: msg.clickCount || (msg.eventType === 'mouseMoved' ? 0 : 1),
          modifiers: msg.modifiers || 0
        })
      } else if (kind === 'wheel') {
        const x = clampInt(msg.x, 0, this.viewport.width, 0)
        const y = clampInt(msg.y, 0, this.viewport.height, 0)
        await ts.cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x,
          y,
          deltaX: Number(msg.deltaX) || 0,
          deltaY: Number(msg.deltaY) || 0,
          modifiers: msg.modifiers || 0
        })
      } else if (kind === 'key') {
        await ts.cdp.send('Input.dispatchKeyEvent', {
          type: msg.eventType,
          key: msg.key || '',
          code: msg.code || '',
          text: msg.text || undefined,
          windowsVirtualKeyCode: msg.keyCode || 0,
          modifiers: msg.modifiers || 0
        })
      } else if (kind === 'insertText' && typeof msg.text === 'string' && msg.text.length > 0) {
        await ts.cdp.send('Input.insertText', { text: msg.text })
      }
    } catch (err) {
      // Transient CDP errors (e.g. Internal error / Target closed during navigation) must not surface red banners to the UI
      const m = String((err && err.message) || err)
      if (/Target closed|Session closed|Page crashed/i.test(m) && !this._isPageAlive(ts)) {
        ts.cdp = null
      }
    }
  }

  async handlePick(sessionId, pageId, msg) {
    const s = this._getSession(sessionId)
    const ts = this._getTabState(s, pageId) || this._getAiControlledTabState(s)
    if (ts && ts.source === 'external') {
      const live = this.relayHub ? this.relayHub.getTab(ts.pageId) : null
      if (!live || live.visibility !== 'VISIBLE') return null
      return this.relayHub.rpc(ts.pageId, 'pick', {
        action: String((msg && msg.action) || '').trim(),
        x: msg && msg.x,
        y: msg && msg.y,
        deltaY: Number(msg && msg.deltaY) || 0,
        key: String((msg && msg.key) || '')
      }).catch(() => null)
    }
    if (!this._isPageAlive(ts)) return null
    const page = ts.page
    const action = String((msg && msg.action) || '').trim()
    if (action === 'clear') {
      await page.evaluate(() => { window.__dshAbPick = null }).catch(() => {})
      return null
    }
    const x = clampInt(msg && msg.x, 0, this.viewport.width, 0)
    const y = clampInt(msg && msg.y, 0, this.viewport.height, 0)
    const deltaY = Number(msg && msg.deltaY) || 0
    const key = String((msg && msg.key) || '')
    try {
      return await page.evaluate(({ action, x, y, deltaY, key }) => {
        const PICK_MAX_ATTRS = 8
        const PICK_MAX_TEXT = 80
        const PICK_TOKEN_OPEN = 'element\u00ab'
        const PICK_TOKEN_CLOSE = '\u00bb'

        function pickSelector(el) {
          if (el.id) return '#' + CSS.escape(el.id)
          const parts = []
          let cur = el
          while (cur && parts.length < 4) {
            let part = cur.tagName.toLowerCase()
            const classes = []
            for (let i = 0; i < cur.classList.length && classes.length < 2; i += 1) {
              classes.push(CSS.escape(cur.classList[i]))
            }
            if (classes.length) part += '.' + classes.join('.')
            const sameTag = []
            if (cur.parentElement) {
              const kids = cur.parentElement.children
              for (let j = 0; j < kids.length; j += 1) {
                if (kids[j].tagName === cur.tagName) sameTag.push(kids[j])
              }
            }
            if (sameTag.length > 1) part += ':nth-of-type(' + (sameTag.indexOf(cur) + 1) + ')'
            parts.unshift(part)
            cur = cur.parentElement
          }
          return parts.join(' > ')
        }

        function pickEscape(text) {
          return String(text).replace(/\\/g, '\\\\').replace(/\u00ab/g, '\\u00ab').replace(/\u00bb/g, '\\u00bb')
        }

        function pickHtmlElement(el) {
          const attrs = el.attributes
          const parts = []
          for (let i = 0; i < attrs.length && i < PICK_MAX_ATTRS; i += 1) {
            parts.push(attrs[i].name + '="' + String(attrs[i].value).replace(/"/g, '\\"') + '"')
          }
          if (attrs.length > PICK_MAX_ATTRS) parts.push('...+' + (attrs.length - PICK_MAX_ATTRS) + ' more')
          const tag = el.tagName.toLowerCase()
          const text = String(el.textContent || '').trim().replace(/\s+/g, ' ')
          return '<' + tag + (parts.length ? ' ' + parts.join(' ') : '') + '>' +
            (text.length > PICK_MAX_TEXT ? text.slice(0, PICK_MAX_TEXT) + '\u2026' : text) + '</' + tag + '>'
        }

        function pickToken(el) {
          const r = el.getBoundingClientRect()
          const lines = [
            'DOM Path: ' + pickSelector(el),
            'Position: top=' + Math.round(r.top) + 'px, left=' + Math.round(r.left) +
              'px, width=' + Math.round(r.width) + 'px, height=' + Math.round(r.height) + 'px',
            'HTML Element: ' + pickHtmlElement(el)
          ]
          return PICK_TOKEN_OPEN + pickEscape(lines.join('\n')) + PICK_TOKEN_CLOSE
        }

        function pickStackAt(px, py) {
          let list = []
          try { list = document.elementsFromPoint(px, py) } catch { list = [] }
          const kept = []
          for (let i = 0; i < list.length; i += 1) {
            if (list[i] && list[i].nodeType === 1) kept.push(list[i])
          }
          let cur = kept.length ? kept[kept.length - 1] : null
          while (cur && cur.parentElement) {
            cur = cur.parentElement
            if (kept.indexOf(cur) < 0) kept.push(cur)
          }
          return kept
        }

        function rectOf(el) {
          const r = el.getBoundingClientRect()
          return { left: r.left, top: r.top, width: r.width, height: r.height }
        }

        let st = window.__dshAbPick
        if (!st || typeof st !== 'object') {
          st = { stack: [], current: null }
          window.__dshAbPick = st
        }

        if (action === 'hover') {
          const list = pickStackAt(x, y)
          if (!list.length) {
            st.stack = []
            st.current = null
            return { type: 'pick_hover', rect: null }
          }
          st.stack = list
          st.current = list[0]
          return {
            type: 'pick_hover',
            rect: rectOf(st.current),
            tag: '<' + st.current.tagName.toLowerCase() + '>',
            selector: pickSelector(st.current)
          }
        }

        if (action === 'step') {
          const hovered = st.current
          if (!hovered || !hovered.isConnected) return null
          const stack = Array.isArray(st.stack) ? st.stack : []
          const at = stack.indexOf(hovered)
          let target = null
          if (at >= 0) {
            const next = deltaY < 0 ? Math.min(at + 1, stack.length - 1) : Math.max(at - 1, 0)
            target = stack[next] || null
          } else {
            target = deltaY < 0 ? hovered.parentElement : hovered.firstElementChild
          }
          if (!target || target.nodeType !== 1) return null
          st.current = target
          return {
            type: 'pick_hover',
            rect: rectOf(target),
            tag: '<' + target.tagName.toLowerCase() + '>',
            selector: pickSelector(target)
          }
        }

        if (action === 'key') {
          const hovered = st.current
          if (!hovered || !hovered.isConnected) return null
          let target = null
          if (key === 'ArrowUp') target = hovered.parentElement
          else if (key === 'ArrowDown') target = hovered.firstElementChild
          else if (key === 'ArrowLeft' || key === 'ArrowRight') {
            const parent = hovered.parentElement
            if (parent) {
              const sibs = []
              for (let i = 0; i < parent.children.length; i += 1) sibs.push(parent.children[i])
              target = sibs[sibs.indexOf(hovered) + (key === 'ArrowRight' ? 1 : -1)] || null
            }
          }
          if (!target || target.nodeType !== 1) return null
          st.current = target
          return {
            type: 'pick_hover',
            rect: rectOf(target),
            tag: '<' + target.tagName.toLowerCase() + '>',
            selector: pickSelector(target)
          }
        }

        if (action === 'click') {
          let el = (st.current && st.current.isConnected) ? st.current : null
          if (!el) {
            const list = pickStackAt(x, y)
            if (list.length) {
              st.stack = list
              el = list[0]
              st.current = el
            }
          }
          if (!el || el.nodeType !== 1) return null
          return {
            type: 'pick_result',
            token: pickToken(el),
            tag: '<' + el.tagName.toLowerCase() + '>',
            rect: rectOf(el),
            selector: pickSelector(el)
          }
        }

        return null
      }, { action, x, y, deltaY, key })
    } catch {
      return null
    }
  }

  async _withAiLock(sessionId, label, fn) {
    const s = this._getSession(sessionId)
    s.aiBusy = true
    s.aiAction = label
    this.broadcastSessionStates(sessionId)
    try {
      return await fn(s)
    } finally {
      s.aiBusy = false
      s.aiAction = ''
      for (const ts of s.tabStates) {
        this._scheduleSuspendCheck(s, ts)
      }
      this.broadcastSessionStates(sessionId)
    }
  }

  async open(sessionId, url, opts = {}) {
    if (opts && opts.fromUi) {
      const s = this._getSession(sessionId)
      return this._openInner(s, sessionId, url, opts)
    }
    return this._withAiLock(sessionId, `open ${url}`, (s) => this._openInner(s, sessionId, url, opts))
  }

  _resolveExternalBrowser(browserQuery) {
    if (!this.relayHub) return { match: null, available: [] }
    const available = this.relayHub.listExternalBrowsers()
    const q = String(browserQuery || '').trim().toLowerCase()
    if (!available.length) return { match: null, available }
    if (!q) return { match: available[0], available }
    const exactId = available.find((b) => String(b.instanceId || '').toLowerCase() === q)
    if (exactId) return { match: exactId, available }
    const nameMatch = available.find((b) =>
      String(b.browserName || '').toLowerCase().includes(q)
      || String(b.instanceId || '').toLowerCase().includes(q)
    )
    return { match: nameMatch || null, available }
  }

  async _openInner(s, sessionId, url, opts = {}) {
      const target = String(opts.target || 'auto').toLowerCase()
      const browserQuery = String(opts.browser || '').trim()
      const explicitExtTs = opts.pageId ? this._getTabState(s, opts.pageId) : null
      const controlledTs = this._getAiControlledTabState(s)

      if (target === 'external') {
        if (explicitExtTs && explicitExtTs.source === 'external') {
          return this._externalNavigate(s, explicitExtTs, url, { fromUi: !!opts.fromUi })
        }
        const { match, available } = this._resolveExternalBrowser(browserQuery)
        if (!match) {
          return {
            ok: false,
            errorCode: 'NO_EXTERNAL_BROWSER',
            message: browserQuery
              ? `未找到匹配 "${browserQuery}" 的已连接真实浏览器。当前已连接：${available.map((b) => `${b.browserName}(${b.instanceId})`).join(', ') || '无'}`
              : '当前没有已连接的真实浏览器扩展，请先在浏览器中开启 DSH AI Browser Relay。',
            externalBrowsers: available
          }
        }
        if (controlledTs && controlledTs.source === 'external' && controlledTs.extInstanceId === match.instanceId) {
          return this._externalNavigate(s, controlledTs, url, { fromUi: !!opts.fromUi })
        }
        if (!this.relayHub || typeof this.relayHub.createExternalTab !== 'function') {
          return { ok: false, errorCode: 'NO_RELAY_HUB', message: 'External relay hub unavailable' }
        }
        const created = await this.relayHub.createExternalTab(match.instanceId, url, { active: true })
        let ts = this._getTabState(s, created.pageId)
        if (!ts) ts = this._newTabState(s, created.pageId, { source: 'external' })
        ts.sidebarOpen = true
        ts.savedUrl = created.url || url
        ts.lastTitle = created.title || ''
        if (!opts.fromUi) {
          if (s.aiControlledPageId && s.aiControlledPageId !== ts.pageId && isExternalPageId(s.aiControlledPageId)) {
            this._releaseExternalLock(s.aiControlledPageId, s.id)
          }
          this._acquireExternalLock(ts.pageId, s.id)
          s.aiControlledPageId = ts.pageId
        }
        this._refreshExternalTabState(ts)
        this.notifyAutoOpen(s.id, ts.pageId)
        this.notifyFocusTab(s.id, ts.pageId)
        this._syncExternalWatch(ts)
        this.broadcastSessionStates(s.id)
        return { ok: true, created: true, browser: match.browserName, ...this.getState(s.id, ts.pageId) }
      }

      if (target !== 'builtin') {
        const targetExtTs = (explicitExtTs && explicitExtTs.source === 'external')
          ? explicitExtTs
          : (!opts.pageId && controlledTs && controlledTs.source === 'external' ? controlledTs : null)
        if (targetExtTs) {
          return this._externalNavigate(s, targetExtTs, url, { fromUi: !!opts.fromUi })
        }
      }
      if (opts.viewport) {
        if (typeof opts.viewport === 'string') {
          await this.setViewportMode(opts.viewport)
        } else if (typeof opts.viewport === 'object' && opts.viewport.width && opts.viewport.height) {
          await this.setViewportMode('custom', opts.viewport)
        }
      }
      const explicitBuiltinTs = (opts.pageId && !isExternalPageId(opts.pageId))
        ? (() => {
            const candidate = this._getTabState(s, opts.pageId)
            return (candidate && candidate.source !== 'external') ? candidate : null
          })()
        : null
      const controlledBuiltinTs = (controlledTs && controlledTs.source !== 'external') ? controlledTs : null
      const existingTs = explicitBuiltinTs
        || controlledBuiltinTs
        || this._newTabState(s, (opts.pageId && !isExternalPageId(opts.pageId)) ? opts.pageId : undefined)
      const prevControlledId = s.aiControlledPageId
      if (!opts.fromUi) {
        if (prevControlledId && prevControlledId !== existingTs.pageId && isExternalPageId(prevControlledId)) {
          this._releaseExternalLock(prevControlledId, s.id)
        }
        // AI 开页：自动接管这一页（此前接管着的旧页自动退回自由页）。
        s.aiControlledPageId = existingTs.pageId
        existingTs.sidebarOpen = true
      }
      const page = await this.ensureStarted(sessionId, {
        pageId: existingTs.pageId,
        skipRestoreUrl: true,
        fromUi: !!opts.fromUi
      })
      const ts = existingTs
      if (!opts.fromUi && ts) {
        this.notifyAutoOpen(sessionId, ts.pageId)
        if (prevControlledId !== ts.pageId) {
          this.notifyFocusTab(sessionId, ts.pageId)
          this.broadcastSessionStates(s.id)
        }
      }
      let targetUrl = String(url || '').trim()
      if (!targetUrl) throw new Error('url is required')
      const hasExplicitScheme = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|about:|data:|blob:|file:|javascript:)/i.test(targetUrl)
      let fallbackHttpUrl = null
      if (!hasExplicitScheme) {
        const hostPart = targetUrl.split(/[/?#]/)[0]
        const portMatch = hostPart.match(/:(\d+)$/)
        const hasNonHttpsPort = !!(portMatch && portMatch[1] !== '443')
        const isLocalHost = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/i.test(hostPart)
        if (isLocalHost || hasNonHttpsPort) {
          targetUrl = 'http://' + targetUrl
        } else {
          fallbackHttpUrl = 'http://' + targetUrl
          targetUrl = 'https://' + targetUrl
        }
      }
      if (!opts.fromUi) {
        await this.emitCursor(sessionId, this.viewport.width * 0.5, 42, `browser_open · ${targetUrl.slice(0, 24)}`, false, true, 'pointer')
      }
      const waitUntil = opts.waitUntil || 'domcontentloaded'
      const timeout = clampInt(opts.timeoutMs, 1000, 60000, 20000)
      let activePage = page
      const gotoWithFallback = async (p) => {
        try {
          return await p.goto(targetUrl, { waitUntil, timeout })
        } catch (err) {
          const msg = stripAnsi((err && err.message) || err)
          if (fallbackHttpUrl && /ERR_SSL_|ERR_CONNECTION_CLOSED|ERR_CONNECTION_RESET|ERR_EMPTY_RESPONSE|ERR_HTTP2_PROTOCOL_ERROR|ERR_FAILED/i.test(msg)) {
            targetUrl = fallbackHttpUrl
            return await p.goto(targetUrl, { waitUntil, timeout })
          }
          throw err
        }
      }
      let resp = null
      let downloadStarted = false
      try {
        resp = await gotoWithFallback(activePage)
      } catch (err) {
        const msg = stripAnsi((err && err.message) || err)
        if (/Download is starting/i.test(msg)) {
          downloadStarted = true
        } else if (/Page crashed|Target closed|Target page, context or browser has been closed/i.test(msg)) {
          try { if (ts.page) await ts.page.close().catch(() => {}) } catch {}
          ts.page = null
          ts.cdp = null
          ts.screencastActive = false
          activePage = await this.ensureStarted(sessionId, { pageId: ts ? ts.pageId : undefined, skipRestoreUrl: true, fromUi: !!opts.fromUi })
          try {
            resp = await gotoWithFallback(activePage)
          } catch (retryErr) {
            const retryMsg = stripAnsi((retryErr && retryErr.message) || retryErr)
            if (/Download is starting/i.test(retryMsg)) {
              downloadStarted = true
            } else {
              throw new Error(retryMsg)
            }
          }
        } else {
          throw new Error(msg)
        }
      }
      if (ts) {
        ts.savedUrl = activePage.url() || targetUrl
        this.broadcastTabState(s, ts)
      }
      const out = {
        url: activePage.url(),
        title: await activePage.title().catch(() => ''),
        status: resp ? resp.status() : null,
        pageId: ts ? ts.pageId : null,
        source: 'builtin',
        viewport: { ...this.viewport, mode: this.viewportMode }
      }
      if (downloadStarted) {
        out.downloadStarted = true
        out.requestedUrl = targetUrl
        out.note = 'Navigation triggered a file download instead of rendering a page.'
      }
      return out
  }

  async navigateNav(sessionId, pageId, action) {
    const s = this._getSession(sessionId)
    const ts = this._getTabState(s, pageId)
    if (ts && ts.source === 'external') {
      const check = this._checkExternalActionable(s, ts, { consumeOnFail: false })
      if (!check.ok) return check
      const res = await this.relayHub.rpc(ts.pageId, 'nav', { action })
      if (res && res.url) ts.savedUrl = res.url
      if (res && res.title) ts.lastTitle = res.title
      this.broadcastTabState(s, ts)
      return res || { url: ts.savedUrl, title: ts.lastTitle }
    }
    const page = await this.ensureStarted(sessionId, { pageId, fromUi: true })
    if (action === 'back') await page.goBack({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {})
    else if (action === 'forward') await page.goForward({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {})
    else if (action === 'reload') await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {})
    const tsAfter = this._getTabState(s, pageId)
    if (tsAfter) this.broadcastTabState(s, tsAfter)
    return { url: page.url(), title: await page.title().catch(() => '') }
  }

  async snapshot(sessionId, opts = {}) {
    const s0 = this._getSession(sessionId)
    const ctrlTs = this._getAiControlledTabState(s0)
    if (!ctrlTs) {
      return { ok: false, message: NO_AI_CONTROL_MESSAGE }
    }
    if (ctrlTs.source === 'external') {
      return this._withAiLock(sessionId, 'snapshot', (s) => this._externalSnapshot(s, ctrlTs, opts))
    }
    return this._withAiLock(sessionId, 'snapshot', async (s) => {
      const page = await this.ensureStarted(sessionId)
      await this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, s.aiCursor.y || 90, 'browser_snapshot · 读取页面', false, false, 'pointer')
      const maxItems = clampInt(opts.maxItems, 10, 300, 120)
      const rootSelector = opts.selector ? String(opts.selector).trim() : ''
      const data = await page.evaluate(({ limit, rootSel }) => {
        const rootEl = rootSel ? document.querySelector(rootSel) : document
        if (rootSel && !rootEl) {
          return {
            title: document.title || '',
            url: location.href,
            scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY), h: document.documentElement.scrollHeight },
            rootNotFound: true,
            items: []
          }
        }
        const isVisible = (el) => {
          const r = el.getBoundingClientRect()
          if (r.width <= 0 || r.height <= 0) return false
          const cs = getComputedStyle(el)
          return cs.visibility !== 'hidden' && cs.display !== 'none' && parseFloat(cs.opacity || '1') > 0
        }
        const cssHint = (el) => {
          if (el.id) return '#' + CSS.escape(el.id)
          const dt = el.getAttribute('data-testid') || el.getAttribute('data-tab') || el.getAttribute('data-hometab')
          if (dt) {
            const attr = el.hasAttribute('data-testid') ? 'data-testid' : el.hasAttribute('data-tab') ? 'data-tab' : 'data-hometab'
            return `${el.tagName.toLowerCase()}[${attr}="${dt}"]`
          }
          const name = el.getAttribute('name')
          if (name) return `${el.tagName.toLowerCase()}[name="${name}"]`
          const aria = el.getAttribute('aria-label')
          if (aria) return `${el.tagName.toLowerCase()}[aria-label="${aria.slice(0, 40)}"]`
          const cls = (typeof el.className === 'string' ? el.className : '').trim().split(/\s+/).filter(Boolean).slice(0, 2)
          return el.tagName.toLowerCase() + (cls.length ? '.' + cls.join('.') : '')
        }
        const isInModal = (el) => {
          if (el.closest('dialog[open],[role="dialog"],[aria-modal="true"],.modal,.dialog,.auth-modal')) return true
          let cur = el.parentElement
          while (cur && cur !== document.body) {
            const cs = getComputedStyle(cur)
            const z = parseInt(cs.zIndex, 10)
            if (cs.position === 'fixed' && Number.isFinite(z) && z >= 50) {
              const r = cur.getBoundingClientRect()
              if (r.width >= 200 && r.height >= 120) return true
            }
            cur = cur.parentElement
          }
          return false
        }
        const labelHint = (el) => {
          const tag = el.tagName.toLowerCase()
          if (tag !== 'input' && tag !== 'select' && tag !== 'textarea') return ''
          const inputType = (el.getAttribute('type') || '').toLowerCase()
          if (inputType === 'submit' || inputType === 'button' || inputType === 'reset' || inputType === 'hidden') return ''
          const norm = (s) => String(s || '').trim().replace(/\s+/g, ' ').slice(0, 60)
          if (el.labels && el.labels.length) {
            const t = norm(el.labels[0].innerText)
            if (t) return t
          }
          const lblBy = el.getAttribute('aria-labelledby')
          if (lblBy) {
            const ref = document.getElementById(lblBy.split(/\s+/)[0])
            const t = norm(ref && ref.innerText)
            if (t) return t
          }
          const wrapLbl = el.closest('label')
          if (wrapLbl) {
            const t = norm(wrapLbl.innerText)
            if (t) return t
          }
          const prev = el.previousElementSibling
          if (prev && !prev.matches('input,select,textarea')) {
            const t = norm(prev.innerText)
            if (t) return t
          }
          let box = el.parentElement
          for (let d = 0; d < 2 && box && box !== document.body; d++, box = box.parentElement) {
            if (box.querySelectorAll('input,select,textarea').length !== 1) break
            const lbl = box.querySelector('label')
            const lt = norm(lbl && lbl.innerText)
            if (lt) return lt
            const bt = norm(box.innerText)
            if (bt && bt !== norm(el.value)) return bt
          }
          return ''
        }
        const nodes = rootEl.querySelectorAll('a,button,input,select,textarea,[role="button"],[role="tab"],[role="link"],[tabindex]')
        const modalItems = []
        const pageItems = []
        for (const el of nodes) {
          if (!isVisible(el)) continue
          const inModal = isInModal(el)
          if (!inModal && pageItems.length >= limit) continue
          const r = el.getBoundingClientRect()
          const tag = el.tagName.toLowerCase()
          const inputType = (el.getAttribute('type') || '').toLowerCase()
          const isFormField = tag === 'input' || tag === 'select' || tag === 'textarea'
          const rawVal = (isFormField && inputType !== 'password' && el.value !== undefined) ? String(el.value).trim().replace(/\s+/g, ' ').slice(0, 80) : ''
          const text = (el.innerText || rawVal || el.getAttribute('placeholder') || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 80)
          const label = labelHint(el)
          const rawHref = tag === 'a' ? (el.getAttribute('href') || el.href || '').trim() : ''
          const href = rawHref && !rawHref.toLowerCase().startsWith('javascript:') ? rawHref.slice(0, 140) : ''
          const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true')
          const selectOpts = tag === 'select' && el.options
            ? Array.from(el.options).slice(0, 30).map((opt) => ({
                value: String(opt.value || '').slice(0, 60),
                text: String(opt.text || '').trim().replace(/\s+/g, ' ').slice(0, 60),
                ...(opt.selected ? { selected: true } : {})
              }))
            : null
          const item = {
            tag,
            selector: cssHint(el),
            text,
            ...(label && label !== text ? { label } : {}),
            ...(rawVal ? { value: rawVal } : {}),
            ...(href ? { href } : {}),
            ...(disabled ? { disabled: true } : {}),
            ...(selectOpts && selectOpts.length ? { options: selectOpts } : {}),
            box: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
          }
          const roleAttr = el.getAttribute('role')
          if (roleAttr) item.role = roleAttr
          if (inModal) {
            item.inModal = true
            modalItems.push(item)
          } else {
            pageItems.push(item)
          }
        }
        const items = modalItems.concat(pageItems).slice(0, limit)
        return {
          title: document.title || '',
          url: location.href,
          scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY), h: document.documentElement.scrollHeight },
          items
        }
      }, { limit: maxItems, rootSel: rootSelector })

      const result = {
        ...data,
        viewport: { ...this.viewport, mode: this.viewportMode }
      }
      if (opts.includeScreenshot) {
        const shot = await this._capturePng(sessionId, false)
        result.screenshotPath = this._writeShot(shot.png)
        Object.assign(result.viewport, shot.viewport)
      }
      return result
    })
  }

  _resolveLocator(page, step, visibleOnly = true, { first = true } = {}) {
    let loc
    const textPattern = step.text
      ? (step.exact
          ? new RegExp('^\\s*' + String(step.text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$')
          : String(step.text))
      : null
    if (step.selector) {
      loc = page.locator(step.selector)
      if (textPattern) loc = loc.filter({ hasText: textPattern })
    } else if (step.role) {
      loc = page.getByRole(step.role, step.name ? { name: step.name, exact: !!step.exact } : undefined)
      if (textPattern) loc = loc.filter({ hasText: textPattern })
    } else if (step.text) {
      loc = page.getByText(step.text, { exact: !!step.exact })
    } else {
      throw new Error(`Step "${step.action}" requires selector, role, or text`)
    }
    if (visibleOnly && typeof loc.filter === 'function') {
      loc = loc.filter({ visible: true })
    }
    return first ? loc.first() : loc
  }

  async _resolvePoint(page, step, timeout, actionLabel) {
    if (step.selector || step.role || step.text) {
      const loc = this._resolveLocator(page, step)
      const b = await loc.boundingBox({ timeout })
      if (!b) throw new Error(`Visible element not found for ${actionLabel}: ${String(step.text || step.name || step.selector || '(unknown)').slice(0, 24)}`)
      return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
    }
    const px = typeof step.fromX === 'number' ? step.fromX : step.x
    const py = typeof step.fromY === 'number' ? step.fromY : step.y
    if (typeof px === 'number' && Number.isFinite(px) && typeof py === 'number' && Number.isFinite(py)) {
      return { x: px, y: py }
    }
    throw new Error(`Step "${actionLabel}" requires selector/role/text or numeric coordinates`)
  }

  async act(sessionId, steps = []) {
    if (!Array.isArray(steps) || steps.length === 0) {
      throw new Error('steps must be a non-empty array')
    }
    const s0 = this._getSession(sessionId)
    const ctrlTs = this._getAiControlledTabState(s0)
    if (!ctrlTs) {
      return { ok: false, message: NO_AI_CONTROL_MESSAGE }
    }
    steps = steps.map(step => {
      if (step?.action === 'wait' && step.state !== undefined && !['visible','hidden','attached','detached'].includes(step.state)) {
        throw Error('Invalid wait state')
      }
      if (step?.action === 'click' && step.button !== undefined && !['left','right','middle'].includes(step.button)) {
        throw Error('Invalid mouse button')
      }
      if (!['paste', 'typeText', 'insertText'].includes(step?.action)) return step
      const text = step.text ?? step.value
      if (typeof text !== 'string') throw new Error('insertText requires explicit text or value; use press Control+v for clipboard paste')
      if (!step.selector && (step.role || step.name || step.x != null || step.y != null)) {
        throw new Error('insertText takes a CSS selector or the focused element. Use click first for other targets.')
      }
      return { ...step, action: 'insertText', text }
    })
    if (ctrlTs.source === 'external') {
      return this._withAiLock(sessionId, `act (${steps.length} steps)`, (s) => this._externalAct(s, ctrlTs, steps))
    }
    return this._withAiLock(sessionId, `act (${steps.length} steps)`, async (s) => {
      const page = await this.ensureStarted(sessionId)
      const results = []
      const glideMs = steps.length >= 3 ? 90 : 220
      let completedNormally = false
      let autoReleasedMouse = null
      try {
        for (let i = 0; i < steps.length; i++) {
          const step = steps[i] || {}
          const action = String(step.action || '').trim()
          const defaultTimeout = (action === 'wait' || action === 'upload' || action === 'set_files') ? 4500 : 1000
          const timeout = clampInt(step.timeoutMs, 300, 30000, defaultTimeout)
          const t0 = Date.now()
          try {
            const targetDesc = String(step.text || step.name || step.selector || '').slice(0, 24)
          if (action === 'click') {
            if (typeof step.x === 'number' && typeof step.y === 'number' && !step.selector && !step.text && !step.role) {
              await this.emitCursor(sessionId, step.x, step.y, 'browser_act · 点击坐标', true, glideMs, 'pointer')
              await page.mouse.click(step.x, step.y, { button: step.button ?? 'left' })
            } else {
              const loc = this._resolveLocator(page, step)
              const b = await loc.boundingBox({ timeout })
              if (!b) throw new Error(`Visible element not found for click: ${targetDesc || '(unknown)'}`)
              if (await loc.isDisabled({ timeout: 200 }).catch(() => false)) {
                throw new Error(`Element is disabled for click: ${targetDesc || '(unknown)'}`)
              }
              await this.emitCursor(sessionId, b.x + b.width / 2, b.y + b.height / 2, targetDesc ? `browser_act · 点击 ${targetDesc}` : 'browser_act · 点击元素', true, glideMs, 'pointer')
              await loc.click({ timeout, button: step.button ?? 'left' })
            }
            results.push({ index: i, action, ok: true, ms: Date.now() - t0 })
          } else if (action === 'fill') {
            const loc = this._resolveLocator(page, step)
            const b = await loc.boundingBox({ timeout })
            if (!b) throw new Error(`Visible element not found for fill: ${targetDesc || '(unknown)'}`)
            await this.emitCursor(sessionId, b.x + b.width / 2, b.y + b.height / 2, targetDesc ? `browser_act · 输入 ${targetDesc}` : 'browser_act · 输入文本', false, glideMs, 'pointer')
            await loc.fill(String(step.value ?? ''), { timeout })
            results.push({ index: i, action, ok: true, ms: Date.now() - t0 })
          } else if (action === 'select') {
            const loc = this._resolveLocator(page, step)
            const b = await loc.boundingBox({ timeout })
            if (!b) throw new Error(`Visible element not found for select: ${targetDesc || '(unknown)'}`)
            await this.emitCursor(sessionId, b.x + b.width / 2, b.y + b.height / 2, targetDesc ? `browser_act · 选择 ${targetDesc}` : 'browser_act · 选择选项', true, glideMs, 'pointer')
            let selected
            if (step.label !== undefined) {
              selected = await loc.selectOption({ label: String(step.label) }, { timeout })
            } else if (typeof step.index === 'number') {
              selected = await loc.selectOption({ index: step.index }, { timeout })
            } else if (step.value !== undefined) {
              try {
                selected = await loc.selectOption(String(step.value), { timeout })
              } catch (selErr) {
                selected = await loc.selectOption({ label: String(step.value) }, { timeout: Math.min(timeout, 500) }).catch(() => { throw selErr })
              }
            } else {
              throw new Error('Step "select" requires value, label, or index')
            }
            results.push({ index: i, action, ok: true, selected, ms: Date.now() - t0 })
          } else if (action === 'press') {
            const key = String(step.key || 'Enter')
            await this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, s.aiCursor.y || this.viewport.height * 0.5, `browser_act · 按键 ${key}`, false, 0, 'pointer')
            if (step.selector || step.role || step.text) {
              await this._resolveLocator(page, step).press(key, { timeout })
            } else {
              await page.keyboard.press(key)
            }
            results.push({ index: i, action, ok: true, ms: Date.now() - t0 })
          } else if (action === 'hover') {
            if (typeof step.x === 'number' && typeof step.y === 'number' && !step.selector && !step.text && !step.role) {
              await this.emitCursor(sessionId, step.x, step.y, 'browser_act · 悬停坐标', false, glideMs, 'pointer')
              await page.mouse.move(step.x, step.y)
            } else {
              const loc = this._resolveLocator(page, step)
              const b = await loc.boundingBox({ timeout })
              if (!b) throw new Error(`Visible element not found for hover: ${targetDesc || '(unknown)'}`)
              await this.emitCursor(sessionId, b.x + b.width / 2, b.y + b.height / 2, targetDesc ? `browser_act · 悬停 ${targetDesc}` : 'browser_act · 悬停元素', false, glideMs, 'pointer')
              await loc.hover({ timeout })
            }
            results.push({ index: i, action, ok: true, ms: Date.now() - t0 })
          } else if (action === 'mousedown') {
            const btn = (step.button === 'right' || step.button === 'middle') ? step.button : 'left'
            const pt = await this._resolvePoint(page, step, timeout, 'mousedown')
            await this.emitCursor(sessionId, pt.x, pt.y, targetDesc ? `browser_act · 按住 ${targetDesc}` : 'browser_act · 按住鼠标', true, glideMs, 'pointer')
            await page.mouse.move(pt.x, pt.y)
            await page.mouse.down({ button: btn })
            s._mouseDownButton = btn
            s._mouseKeepPressed = !!step.keepPressed
            results.push({ index: i, action, ok: true, button: btn, x: Math.round(pt.x), y: Math.round(pt.y), ms: Date.now() - t0 })
          } else if (action === 'mousemove') {
            let tx, ty
            if (step.selector || step.role || step.text) {
              const pt = await this._resolvePoint(page, step, timeout, 'mousemove')
              tx = pt.x
              ty = pt.y
            } else {
              const absX = typeof step.toX === 'number' ? step.toX : step.x
              const absY = typeof step.toY === 'number' ? step.toY : step.y
              if (typeof absX === 'number' && Number.isFinite(absX) && typeof absY === 'number' && Number.isFinite(absY)) {
                tx = absX
                ty = absY
              } else if (typeof step.dx === 'number' || typeof step.dy === 'number') {
                const curX = Number.isFinite(s.aiCursor.x) ? s.aiCursor.x : this.viewport.width * 0.5
                const curY = Number.isFinite(s.aiCursor.y) ? s.aiCursor.y : this.viewport.height * 0.5
                tx = curX + (Number(step.dx) || 0)
                ty = curY + (Number(step.dy) || 0)
              } else {
                throw new Error('Step "mousemove" requires selector/role/text, (x, y)/(toX, toY), or (dx, dy)')
              }
            }
            const moveSteps = clampInt(step.steps, 1, 50, 8)
            await page.mouse.move(tx, ty, { steps: moveSteps })
            await this.emitCursor(sessionId, tx, ty, s._mouseDownButton ? 'browser_act · 拖动中' : 'browser_act · 移动鼠标', false, 0, 'pointer')
            results.push({ index: i, action, ok: true, x: Math.round(tx), y: Math.round(ty), ms: Date.now() - t0 })
          } else if (action === 'mouseup') {
            const btn = (step.button === 'right' || step.button === 'middle' || step.button === 'left') ? step.button : (s._mouseDownButton || 'left')
            let tx = typeof step.toX === 'number' ? step.toX : step.x
            let ty = typeof step.toY === 'number' ? step.toY : step.y
            if (step.selector || step.role || step.text) {
              const pt = await this._resolvePoint(page, step, timeout, 'mouseup')
              tx = pt.x
              ty = pt.y
            }
            if (typeof tx === 'number' && Number.isFinite(tx) && typeof ty === 'number' && Number.isFinite(ty)) {
              await page.mouse.move(tx, ty)
              await this.emitCursor(sessionId, tx, ty, 'browser_act · 松开鼠标', false, 0, 'pointer')
            }
            await page.mouse.up({ button: btn })
            s._mouseDownButton = null
            s._mouseKeepPressed = false
            results.push({ index: i, action, ok: true, button: btn, ms: Date.now() - t0 })
          } else if (action === 'drag') {
            const btn = (step.button === 'right' || step.button === 'middle') ? step.button : 'left'
            const start = await this._resolvePoint(page, step, timeout, 'drag')
            let endX, endY
            if (step.toSelector) {
              const toLoc = page.locator(step.toSelector).filter({ visible: true }).first()
              const tb = await toLoc.boundingBox({ timeout })
              if (!tb) throw new Error(`Visible target element not found for drag: ${String(step.toSelector).slice(0, 24)}`)
              endX = tb.x + tb.width / 2
              endY = tb.y + tb.height / 2
            } else if (typeof step.toX === 'number' && Number.isFinite(step.toX) && typeof step.toY === 'number' && Number.isFinite(step.toY)) {
              endX = step.toX
              endY = step.toY
            } else if (typeof step.dx === 'number' || typeof step.dy === 'number') {
              endX = start.x + (Number(step.dx) || 0)
              endY = start.y + (Number(step.dy) || 0)
            } else {
              throw new Error('Step "drag" requires toSelector, (toX, toY), or (dx, dy)')
            }
            const moveSteps = clampInt(step.steps, 2, 60, 12)
            await this.emitCursor(sessionId, start.x, start.y, targetDesc ? `browser_act · 拖拽 ${targetDesc}` : 'browser_act · 拖拽起点', true, glideMs, 'pointer')
            await page.mouse.move(start.x, start.y)
            await page.mouse.down({ button: btn })
            s._mouseDownButton = btn
            s._mouseKeepPressed = false
            try {
              await page.mouse.move(endX, endY, { steps: moveSteps })
            } finally {
              await page.mouse.up({ button: btn }).catch(() => {})
              s._mouseDownButton = null
            }
            await this.emitCursor(sessionId, endX, endY, 'browser_act · 拖拽完成', false, 0, 'pointer')
            results.push({ index: i, action, ok: true, from: { x: Math.round(start.x), y: Math.round(start.y) }, to: { x: Math.round(endX), y: Math.round(endY) }, ms: Date.now() - t0 })
          } else if (action === 'insertText') {
            if (step.selector) {
              const loc = page.locator(step.selector).first()
              await loc.focus({ timeout })
              if (!await loc.evaluate(el => el.ownerDocument.activeElement === el, undefined, { timeout })) {
                throw new Error('insertText target could not receive focus')
              }
            }
            await page.keyboard.insertText(step.text)
            results.push({ index: i, action, ok: true, ms: Date.now() - t0 })
          } else if (action === 'scroll') {
            const dx = Number(step.dx) || 0
            const dy = step.dy == null ? (dx ? 0 : 400) : Number(step.dy) || 0
            await this.emitCursor(sessionId, this.viewport.width * 0.5, this.viewport.height * 0.5, dy >= 0 ? 'browser_act · 向下滚动' : 'browser_act · 向上滚动', false, glideMs, 'pointer')
            if (step.selector) {
              await page.locator(step.selector).first().evaluate((el, d) => el.scrollBy(d.dx, d.dy), { dx, dy })
            } else {
              await page.mouse.wheel(dx, dy)
            }
            results.push({ index: i, action, ok: true, ms: Date.now() - t0 })
          } else if (action === 'wait') {
            await this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, s.aiCursor.y || 120, 'browser_act · 等待响应', false, 0, 'pointer')
            if (step.selector || step.role || step.text) {
              const wantVisible = !step.state || step.state === 'visible'
              await this._resolveLocator(page, step, wantVisible).waitFor({ state: step.state || 'visible', timeout })
            } else {
              await page.waitForTimeout(clampInt(step.ms, 10, 10000, 300))
            }
            results.push({ index: i, action, ok: true, ms: Date.now() - t0 })
          } else if (action === 'box') {
            const loc = this._resolveLocator(page, step)
            const box = await loc.boundingBox({ timeout })
            if (box) await this.emitCursor(sessionId, box.x + box.width / 2, box.y + box.height / 2, targetDesc ? `browser_act · 测量 ${targetDesc}` : 'browser_act · 测量坐标', false, glideMs, 'pointer')
            results.push({ index: i, action, ok: true, box, ms: Date.now() - t0 })
          } else if (action === 'text') {
            const maxChars = clampInt(step.maxChars, 100, 8000, 1500)
            if (step.all) {
              const loc = this._resolveLocator(page, step, true, { first: false })
              await this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, s.aiCursor.y || 120, targetDesc ? `browser_act · 批量读取 ${targetDesc}` : 'browser_act · 批量读取文本', false, glideMs, 'pointer')
              const texts = await loc.evaluateAll((els, cap) => {
                return els.slice(0, 100).map((el) => {
                  const tag = el.tagName.toLowerCase()
                  const type = (el.getAttribute('type') || '').toLowerCase()
                  let t = ''
                  if (tag === 'input' || tag === 'select' || tag === 'textarea') {
                    t = type === 'password' ? '' : String(el.value ?? '')
                  } else {
                    t = String(el.innerText || '')
                  }
                  return t.trim().slice(0, cap)
                })
              }, maxChars)
              results.push({ index: i, action, ok: true, count: texts.length, texts, ms: Date.now() - t0 })
            } else {
              const loc = this._resolveLocator(page, step)
              await loc.waitFor({ state: 'visible', timeout })
              const b = await loc.boundingBox({ timeout: Math.min(timeout, 250) }).catch(() => null)
              if (b) await this.emitCursor(sessionId, b.x + b.width / 2, b.y + b.height / 2, targetDesc ? `browser_act · 读取 ${targetDesc}` : 'browser_act · 读取文本', false, glideMs, 'pointer')
              const meta = await loc.evaluate((el) => ({
                tag: el.tagName.toLowerCase(),
                type: (el.getAttribute('type') || '').toLowerCase()
              }))
              let text = ''
              if (meta.tag === 'input' || meta.tag === 'select' || meta.tag === 'textarea') {
                text = meta.type === 'password' ? '' : await loc.inputValue({ timeout })
              } else {
                text = await loc.innerText({ timeout })
              }
              results.push({ index: i, action, ok: true, text: text.slice(0, maxChars), ms: Date.now() - t0 })
            }
          } else if (action === 'dialog') {
            if (!Array.isArray(s.pendingDialog)) s.pendingDialog = []
            s.pendingDialog.push({
              accept: step.accept !== false,
              ...(step.promptText !== undefined ? { promptText: String(step.promptText) } : {})
            })
            results.push({ index: i, action, ok: true, queued: s.pendingDialog.length, ms: Date.now() - t0 })
          } else if (action === 'upload' || action === 'set_files') {
            const rawFiles = step.files !== undefined ? step.files : step.file
            if (rawFiles === undefined || rawFiles === null) {
              throw new Error('Step "upload" requires files (file path or array of file paths)')
            }
            const list = Array.isArray(rawFiles) ? rawFiles : [rawFiles]
            const resolvedPaths = []
            for (const item of list) {
              const pStr = String(item || '').trim()
              if (!pStr) throw new Error('Step "upload" contains an empty file path')
              const abs = resolve(pStr)
              if (!existsSync(abs)) {
                throw new Error(`File not found for upload: ${abs}`)
              }
              const fstat = statSync(abs)
              if (!fstat.isFile()) {
                throw new Error(`Upload path is not a regular file: ${abs}`)
              }
              resolvedPaths.push(abs)
            }
            const ts = this._getAiControlledTabState(s)
            let uploadMode = 'direct'
            if (step.selector || step.role || step.text) {
              const loc = this._resolveLocator(page, step, false)
              await loc.waitFor({ state: 'attached', timeout })
              const isFileInput = await loc.evaluate((el) => {
                return el.tagName.toLowerCase() === 'input' && (el.getAttribute('type') || '').toLowerCase() === 'file'
              }).catch(() => false)
              if (isFileInput) {
                const b = await loc.boundingBox({ timeout: 200 }).catch(() => null)
                if (b) {
                  await this.emitCursor(sessionId, b.x + b.width / 2, b.y + b.height / 2, `browser_act · 上传 ${resolvedPaths.length} 个文件`, true, glideMs, 'pointer')
                }
                await loc.setInputFiles(resolvedPaths, { timeout })
              } else {
                uploadMode = 'filechooser'
                const visLoc = this._resolveLocator(page, step, true)
                const b = await visLoc.boundingBox({ timeout })
                if (!b) throw new Error(`Visible element not found for upload trigger: ${targetDesc || '(unknown)'}`)
                await this.emitCursor(sessionId, b.x + b.width / 2, b.y + b.height / 2, `browser_act · 点击上传 ${resolvedPaths.length} 个文件`, true, glideMs, 'pointer')
                if (ts) ts._aiUploading = true
                try {
                  const [fc] = await Promise.all([
                    page.waitForEvent('filechooser', { timeout }),
                    visLoc.click({ timeout })
                  ])
                  await fc.setFiles(resolvedPaths)
                } finally {
                  if (ts) ts._aiUploading = false
                }
              }
            } else if (typeof step.x === 'number' && typeof step.y === 'number') {
              uploadMode = 'filechooser'
              await this.emitCursor(sessionId, step.x, step.y, `browser_act · 点击上传 ${resolvedPaths.length} 个文件`, true, glideMs, 'pointer')
              if (ts) ts._aiUploading = true
              try {
                const [fc] = await Promise.all([
                  page.waitForEvent('filechooser', { timeout }),
                  page.mouse.click(step.x, step.y)
                ])
                await fc.setFiles(resolvedPaths)
              } finally {
                if (ts) ts._aiUploading = false
              }
            } else {
              throw new Error('Step "upload" requires selector, role, text, or (x, y) coordinates')
            }
            results.push({
              index: i,
              action,
              ok: true,
              mode: uploadMode,
              count: resolvedPaths.length,
              files: resolvedPaths.map((fp) => basename(fp)),
              ms: Date.now() - t0
            })
          } else {
            throw new Error(`Unsupported action: ${action}`)
          }
        } catch (err) {
          const cleanErr = stripAnsi((err && err.message) || err)
          results.push({ index: i, action, ok: false, error: cleanErr, ms: Date.now() - t0 })
          if (step.stopOnError !== false) {
            this.broadcastSessionStates(sessionId)
            throw new Error(`browser_act step #${i} (${action}) failed: ${cleanErr}`)
          }
        }
        }
        completedNormally = true
      } finally {
        if (s._mouseDownButton && (!completedNormally || !s._mouseKeepPressed)) {
          const released = await this._releaseMouseIfHeld(s, page)
          if (completedNormally && released) autoReleasedMouse = released
        }
      }
      this.broadcastSessionStates(sessionId)
      const out = {
        url: page.url(),
        title: await page.title().catch(() => ''),
        results
      }
      if (autoReleasedMouse) {
        out.autoReleasedMouse = autoReleasedMouse
      }
      return out
    })
  }

  _writeShot(png, customPath) {
    mkdirSync(this.shotsDir, { recursive: true })
    const path = customPath ? resolve(customPath) : join(this.shotsDir, `shot-${randomUUID()}.png`)
    writeFileSync(path, png)
    return path
  }

  async _capturePng(sessionId, fullPage) {
    const page = await this.ensureStarted(sessionId)
    const measure = () => page.evaluate(() => ({
      width: innerWidth, height: innerHeight, scrollX, scrollY, dpr: devicePixelRatio
    }))
    const before = await measure()
    const png = await page.screenshot({ type: 'png', fullPage: !!fullPage })
    if (!fullPage && JSON.stringify(before) !== JSON.stringify(await measure()))
      throw Error('Viewport changed during capture. Retry the screenshot.')
    return { png, url: page.url(), viewport: { width: before.width, height: before.height } }
  }

  async screenshot(sessionId, opts = {}) {
    checkPreview(opts)
    const s = this._getSession(sessionId)
    const tab = this._getAiControlledTabState(s)
    if (!tab) return { ok: false, message: NO_AI_CONTROL_MESSAGE }
    const external = tab.source === 'external'
    const frame = opts.shotId
      ? this.shots.get(s, tab, opts.shotId)
      : await this._withAiLock(sessionId, 'screenshot', async () => {
          if (external) return this._externalScreenshot(s, tab, opts)
          await this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, s.aiCursor.y || 90, 'browser_screenshot · 截图', false, false, 'pointer')
          return this._capturePng(sessionId, !!opts.fullPage)
        })
    if (!frame.png) return frame
    if (tab !== this._getAiControlledTabState(s)) throw Error('Tab changed during capture. Retry the screenshot.')
    const { png, viewport, url } = frame
    const result = { source: tab.source, pageId: tab.pageId, url, viewport, imageSize: pngSize(png) }
    if (opts.fullPage) return { ...result, path: this._writeShot(png, opts.path) }
    if (!viewport?.width || !viewport?.height) {
      if (opts.grid || opts.points?.length) throw Error('Reload the extension to measure the CSS viewport.')
      return { ...result, path: this._writeShot(png, opts.path), warning: 'No CSS viewport. Reload the extension before using coordinates.' }
    }
    const marked = opts.grid || opts.points?.length ? markScreenshot(png, viewport, opts) : null
    result.path = this._writeShot(marked?.png || png, opts.path)
    result.shotId = opts.shotId || this.shots.put(s, tab, png, viewport, url)
    if (!result.shotId) result.warning = 'Image too large for shotId reuse.'
    if (opts.shotId) result.cached = true
    if (marked) {
      result.points = marked.points
      result.cssBounds = marked.bounds
      if (opts.grid ?? (opts.zoom > 1)) result.gridStep = marked.major
    }
    return result
  }

  async closeSession(sessionId = '__default__') {
    const s = this._getSession(sessionId)
    this.shots.prune(s)
    await this._releaseMouseIfHeld(s)
    this.hideCursor(sessionId)
    const all = [...s.tabStates]
    for (const ts of all) {
      await this._closeTabState(s, ts, true)
    }
    s.aiControlledPageId = null
    this.broadcastSessionStates(sessionId)
    await this._maybeCloseEmptyContext()
    return { closed: true, sessionId: s.id }
  }

  async dispose() {
    for (const sid of Array.from(this.sessions.keys())) {
      await this.closeSession(sid).catch(() => {})
    }
    if (this.context) {
      const ctx = this.context
      this.context = null
      try { await ctx.close() } catch {}
    }
    this.contextTracker.dispose()
    for (const unsub of this._relayUnsubs) {
      try { unsub() } catch {}
    }
    this._relayUnsubs = []
    this.externalLocks.clear()
    this.sessions.clear()
    this.controlClients.clear()
    this._pendingControlEvents.clear()
  }

  // ============================================================================
  // External Real Browser (Chrome Extension Relay) Backend
  // ============================================================================

  attachRelayHub(hub) {
    for (const unsub of this._relayUnsubs) {
      try { unsub() } catch {}
    }
    this._relayUnsubs = []
    this.relayHub = hub || null
    if (!hub) return

    this._relayUnsubs.push(
      hub.on('instanceConnected', () => {
        for (const s of this.sessions.values()) {
          for (const ts of s.tabStates) {
            if (ts.source === 'external') {
              this._refreshExternalTabState(ts)
              this._syncExternalWatch(ts)
            }
          }
          this.broadcastSessionStates(s.id)
        }
      }),

      hub.on('instanceDisconnected', (instanceId) => {
        const now = Date.now()
        for (const s of this.sessions.values()) {
          let touched = false
          for (const ts of s.tabStates) {
            if (ts.source !== 'external' || ts.extInstanceId !== instanceId) continue
            touched = true
            ts.extVisibility = 'DISCONNECTED'
            ts.extAvailable = false
            ts.extUnavailableReason = 'extension_disconnected'
            ts.screencastActive = false
            this._discardFrame(ts)
            // Keep aiControlledPageId (suspended placeholder) so it can recover or AI can call tab_close
            if (s.aiControlledPageId === ts.pageId) {
              this.contextTracker.recordEvent(s.id, {
                kind: 'disconnected',
                pageId: ts.pageId,
                title: ts.lastTitle,
                url: ts.savedUrl,
                running: !!s.agentRunning,
                at: now
              })
            }
          }
          if (touched || s.tabStates.length > 0) this.broadcastSessionStates(s.id)
        }
      }),

      hub.on('tabVisibility', (pageId, ev) => {
        const vis = ev.visibility
        for (const s of this.sessions.values()) {
          const ts = this._getTabState(s, pageId)
          if (!ts || ts.source !== 'external') continue
          ts.extVisibility = vis
          ts.extAvailable = vis === 'VISIBLE'
          ts.extUnavailableReason = vis === 'VISIBLE' ? null : vis.toLowerCase()
          if (ev.url) ts.savedUrl = ev.url
          if (ev.title) ts.lastTitle = ev.title
          if (ev.width > 0 && ev.height > 0) ts.extViewport = { width: ev.width, height: ev.height }

          if (vis !== 'VISIBLE') {
            this._discardFrame(ts)
            ts.screencastActive = false
            if (this.relayHub) this.relayHub.setWatch(pageId, false)
          } else {
            this._syncExternalWatch(ts)
          }

          if (s.aiControlledPageId === pageId) {
            this.contextTracker.recordEvent(s.id, {
              kind: 'visibility',
              status: vis,
              pageId,
              title: ts.lastTitle,
              url: ts.savedUrl,
              running: !!s.agentRunning,
              at: ev.timestamp || Date.now()
            })
          }
          this.broadcastTabState(s, ts)
        }
      }),

      hub.on('tabUrlChanged', (pageId, ev) => {
        for (const s of this.sessions.values()) {
          const ts = this._getTabState(s, pageId)
          if (!ts || ts.source !== 'external') continue
          ts.savedUrl = ev.toUrl || ts.savedUrl
          if (ev.title) ts.lastTitle = ev.title
          if (s.aiControlledPageId === pageId) {
            this.contextTracker.recordEvent(s.id, {
              kind: 'url',
              pageId,
              fromUrl: ev.fromUrl,
              toUrl: ev.toUrl,
              title: ts.lastTitle,
              running: !!s.agentRunning,
              at: ev.timestamp || Date.now()
            })
          }
          this.broadcastTabState(s, ts)
        }
      }),

      hub.on('tabClosed', (pageId, ev) => {
        this._releaseExternalLock(pageId)
        for (const s of this.sessions.values()) {
          const ts = this._getTabState(s, pageId)
          if (!ts || ts.source !== 'external') continue
          ts.extVisibility = 'CLOSED'
          ts.extAvailable = false
          ts.extUnavailableReason = 'tab_closed'
          ts.screencastActive = false
          this._discardFrame(ts)
          // tab_closed immediately releases AI focus & freezes idle tracker; NEVER auto-close sidebar!
          if (s.aiControlledPageId === pageId) {
            this.contextTracker.recordEvent(s.id, {
              kind: 'tab_closed',
              pageId,
              title: ev.title || ts.lastTitle,
              url: ev.url || ts.savedUrl,
              running: !!s.agentRunning,
              at: ev.timestamp || Date.now()
            })
            s.aiControlledPageId = null
          }
          this.broadcastTabState(s, ts)
        }
      }),

      hub.on('tabsChanged', () => {
        for (const s of this.sessions.values()) {
          for (const ts of s.tabStates) {
            if (ts.source !== 'external') continue
            this._refreshExternalTabState(ts)
            this._syncExternalWatch(ts)
          }
        }
        this.broadcastAllStates()
      }),

      hub.on('frame', (pageId, ev) => {
        for (const s of this.sessions.values()) {
          const ts = this._getTabState(s, pageId)
          if (!ts || ts.source !== 'external') continue
          // Cache latest frame whenever external tab is VISIBLE (even before sidebar WS attaches)
          if (!ts.extAvailable || ts.extVisibility !== 'VISIBLE') continue
          if (ev.meta && ev.meta.width > 0 && ev.meta.height > 0) {
            const nextW = Math.round(Number(ev.meta.width))
            const nextH = Math.round(Number(ev.meta.height))
            const prevVp = ts.extViewport
            if (!prevVp || prevVp.width !== nextW || prevVp.height !== nextH) {
              ts.extViewport = { width: nextW, height: nextH }
              this.broadcastTabState(s, ts)
            }
          }
          this._publishFrame(ts, ev.data, ev.meta)
        }
      }),

      hub.on('aiCursor', (pageId, ev) => {
        if (!ev || !Number.isFinite(Number(ev.x)) || !Number.isFinite(Number(ev.y))) return
        for (const s of this.sessions.values()) {
          if (!s.agentRunning || s.aiControlledPageId !== pageId) continue
          const ts = this._getTabState(s, pageId)
          if (!ts || ts.source !== 'external') continue
          ts._extActRealtimeCursorCount = (ts._extActRealtimeCursorCount || 0) + 1
          this.emitCursor(s.id, Number(ev.x), Number(ev.y), ev.label || 'browser_act', !!ev.ripple, false, 'pointer').catch(() => {})
        }
      })
    )
  }

  _acquireExternalLock(extPageId, sessionId) {
    const holder = this.externalLocks.get(extPageId)
    if (holder && holder !== sessionId) {
      const err = new Error(`External tab ${extPageId} is currently locked by another session (${holder})`)
      err.code = 'EXTERNAL_TAB_LOCKED'
      err.lockedBySessionId = holder
      throw err
    }
    this.externalLocks.set(extPageId, sessionId)
  }

  _releaseExternalLock(extPageId, sessionId = null) {
    const holder = this.externalLocks.get(extPageId)
    if (!holder) return
    if (!sessionId || holder === sessionId) {
      this.externalLocks.delete(extPageId)
    }
  }

  _refreshExternalTabState(ts) {
    if (!ts || ts.source !== 'external') return
    const live = this.relayHub ? this.relayHub.getTab(ts.pageId) : null
    const conn = !!(ts.extInstanceId && this.relayHub && this.relayHub.isInstanceConnected(ts.extInstanceId))
    ts.extVisibility = live ? live.visibility : (conn ? 'CLOSED' : 'DISCONNECTED')
    ts.extAvailable = !!(conn && live && live.visibility === 'VISIBLE')
    ts.extUnavailableReason = !conn
      ? 'extension_disconnected'
      : !live
        ? 'tab_closed'
        : live.visibility === 'VISIBLE'
          ? null
          : live.visibility.toLowerCase()
    if (live) {
      if (live.url) ts.savedUrl = live.url
      if (live.title) ts.lastTitle = live.title
      if (typeof live.muted === 'boolean') ts.muted = live.muted
      if (live.width > 0 && live.height > 0) ts.extViewport = { width: live.width, height: live.height }
    }
  }

  _syncExternalWatch(ts, refresh = false) {
    if (!ts || ts.source !== 'external' || !this.relayHub) return
    const live = this.relayHub.getTab(ts.pageId)
    const conn = !!(ts.extInstanceId && this.relayHub.isInstanceConnected(ts.extInstanceId))
    // Streaming unique condition: connected && sidebar watching && B(T) === VISIBLE
    const want = !!(conn && live && live.visibility === 'VISIBLE' && this._hasVisibleClient(ts))
    if (want !== ts.screencastActive || (want && (refresh || !ts.lastFrame))) {
      ts.screencastActive = want
      this.relayHub.setWatch(ts.pageId, want, {
        quality: this.screencastQuality,
        maxWidth: MAX_SCREENCAST_WIDTH,
        maxHeight: MAX_SCREENCAST_HEIGHT
      })
    }
  }

  _currentExternalStatusForBaseline(ts) {
    this._refreshExternalTabState(ts)
    if (ts.extUnavailableReason === 'extension_disconnected') return 'EXTENSION_DISCONNECTED'
    if (ts.extUnavailableReason === 'tab_closed') return 'TAB_CLOSED'
    return ts.extVisibility || 'VISIBLE'
  }

  _captureExternalIdleBaseline(s) {
    const ts = this._getAiControlledTabState(s)
    if (!ts || ts.source !== 'external') {
      this.contextTracker.clearBaseline(s.id)
      return
    }
    const pageStatus = this._currentExternalStatusForBaseline(ts)
    this.contextTracker.captureIdleBaseline(s.id, {
      pageId: ts.pageId,
      pageStatus,
      url: ts.savedUrl || '',
      title: ts.lastTitle || ''
    })
  }

  flushIdleContextDiff(sessionId, now = Date.now()) {
    const s = this._getSession(sessionId)
    const ts = this._getAiControlledTabState(s)
    const current = (ts && ts.source === 'external')
      ? {
          pageId: ts.pageId,
          pageStatus: this._currentExternalStatusForBaseline(ts),
          aiControlled: true,
          url: ts.savedUrl || '',
          title: ts.lastTitle || ''
        }
      : {
          pageId: null,
          pageStatus: 'NONE',
          aiControlled: false,
          url: '',
          title: ''
        }
    return this.contextTracker.flushIdleDiff(s.id, current, now)
  }

  async activateExternalTabForeground(sessionId, pageId) {
    const s = this._getSession(sessionId)
    const ts = this._getTabState(s, pageId)
    if (!ts || ts.source !== 'external' || !this.relayHub) {
      return { ok: false, errorCode: 'NOT_EXTERNAL_TAB' }
    }
    return this.relayHub.rpc(ts.pageId, 'activate_tab', { focusWindow: true })
  }

  async setTabMuted(sessionId, pageId, muted) {
    const s = this._getSession(sessionId)
    const ts = this._getTabState(s, pageId)
    if (!ts) return { ok: false }
    const nextMuted = !!muted
    ts.muted = nextMuted
    if (ts.source === 'external') {
      if (this.relayHub) {
        await this.relayHub.rpc(ts.pageId, 'set_muted', { muted: nextMuted }).catch(() => {})
      }
    } else if (this._isPageAlive(ts)) {
      await ts.page.evaluate((m) => {
        window.__dshAbMuted = !!m
        const apply = () => {
          document.querySelectorAll('audio, video').forEach((el) => { el.muted = !!window.__dshAbMuted })
        }
        apply()
        if (!window.__dshAbMuteObs && document.documentElement) {
          window.__dshAbMuteObs = new MutationObserver(() => apply())
          window.__dshAbMuteObs.observe(document.documentElement, { childList: true, subtree: true })
        }
      }, nextMuted).catch(() => {})
    }
    this.broadcastSessionStates(s.id)
    return { ok: true, muted: nextMuted }
  }

  async openExternalTabInSidebar(sessionId, extPageId, { focusForeground = false } = {}) {
    if (!isExternalPageId(extPageId)) {
      throw new Error(`Invalid external pageId: ${extPageId}`)
    }
    const s = this._getSession(sessionId)
    let ts = this._getTabState(s, extPageId)
    if (!ts) {
      ts = this._newTabState(s, extPageId, { source: 'external' })
    }
    ts.sidebarOpen = true
    if (ts.muted === undefined) {
      ts.muted = true
      if (this.relayHub) {
        this.relayHub.rpc(extPageId, 'set_muted', { muted: true }).catch(() => {})
      }
    }
    if (focusForeground && this.relayHub) {
      await this.relayHub.rpc(extPageId, 'activate_tab', { focusWindow: true }).catch(() => {})
    }
    this._refreshExternalTabState(ts)
    this.notifyAutoOpen(s.id, ts.pageId)
    this.notifyFocusTab(s.id, ts.pageId)
    this._syncExternalWatch(ts)
    this.broadcastSessionStates(s.id)
    return this.getState(s.id, ts.pageId)
  }

  _checkExternalActionable(s, ts, { consumeOnFail = true } = {}) {
    this._refreshExternalTabState(ts)
    if (ts.extAvailable && ts.extVisibility === 'VISIBLE') {
      return { ok: true }
    }
    const reason = ts.extUnavailableReason || 'bg_tab'
    const codeMap = {
      extension_disconnected: 'EXTENSION_DISCONNECTED',
      tab_closed: 'TAB_CLOSED',
      bg_tab: 'EXTERNAL_TAB_BG',
      minimized: 'EXTERNAL_WINDOW_MINIMIZED',
      restricted: 'EXTERNAL_PAGE_RESTRICTED'
    }
    const msgMap = {
      extension_disconnected: '真实浏览器扩展已断开连接，当前外部页不可操作。请向用户确认是否重新开启扩展，或调用 browser_snapshot 查看占位页后用 browser_act 点击「关闭此标签页」（也可调用 browser_control(action="tab_close")）。',
      tab_closed: '该真实浏览器标签页已关闭。请停止对其操作，可调用 browser_snapshot 查看占位页后用 browser_act 点击「关闭此标签页」（或调用 browser_control(action="tab_close") / browser_control(action="tab_list")）。',
      bg_tab: '该真实浏览器标签页当前在 Chrome 后台（BG_TAB），已暂停交互。可调用 browser_snapshot 查看侧栏占位页，并用 browser_act 点击「切回前台」或「关闭此标签页」按钮。',
      minimized: '该真实浏览器标签页所属 Chrome 窗口已最小化（MINIMIZED），已暂停交互。可调用 browser_snapshot 查看侧栏占位页，并用 browser_act 点击「切回前台」或「关闭此标签页」按钮。',
      restricted: '页面受限（非插件问题）：该页面是浏览器受限页（如 Edge 新标签页），浏览器禁止调试附着与画面抓取。请在浏览器中切换到普通网页。'
    }
    if (consumeOnFail) {
      this.contextTracker.consumeByToolError(s.id, ts.pageId, reason)
    }
    return {
      ok: false,
      source: 'external',
      pageId: ts.pageId,
      available: false,
      reason,
      errorCode: codeMap[reason] || 'EXTERNAL_TAB_UNAVAILABLE',
      message: msgMap[reason] || '外部浏览器页面当前不可用。'
    }
  }

  async _externalNavigate(s, ts, url, opts = {}) {
    const check = this._checkExternalActionable(s, ts, { consumeOnFail: true })
    if (!check.ok) return check
    const targetUrl = String(url || '').trim()
    if (!targetUrl) throw new Error('url is required')
    if (!opts.fromUi) {
      const vpW = (ts.extViewport && ts.extViewport.width) || 1280
      await this.emitCursor(s.id, vpW * 0.5, 42, `browser_open · ${targetUrl.slice(0, 24)}`, false, true, 'pointer')
    }
    const res = await this.relayHub.rpc(ts.pageId, 'navigate', { url: targetUrl })
    if (res && res.url) ts.savedUrl = res.url
    if (res && res.title) ts.lastTitle = res.title
    this.broadcastTabState(s, ts)
    return {
      source: 'external',
      pageId: ts.pageId,
      url: (res && res.url) || targetUrl,
      title: (res && res.title) || ts.lastTitle || '',
      viewport: { ...(ts.extViewport || { width: 1280, height: 800 }), mode: 'external' }
    }
  }

  setExternalPlaceholderLayout(sessionId, pageId, layout) {
    const s = this._getSession(sessionId)
    const ts = this._getTabState(s, pageId)
    if (!ts || ts.source !== 'external' || !layout || typeof layout !== 'object') return
    const width = Number(layout.width)
    const height = Number(layout.height)
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return
    const sanitizeBox = (b) => {
      if (!b || typeof b !== 'object') return null
      const x = Number(b.x), y = Number(b.y), w = Number(b.w), h = Number(b.h)
      if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null
      return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) }
    }
    const rawBtns = layout.buttons && typeof layout.buttons === 'object' ? layout.buttons : {}
    ts.extPlaceholderLayout = {
      width: Math.round(width),
      height: Math.round(height),
      buttons: {
        focus_foreground: sanitizeBox(rawBtns.focus_foreground),
        close_tab: sanitizeBox(rawBtns.close_tab)
      }
    }
  }

  _getExternalPlaceholderBoxes(ts) {
    const lay = ts && ts.extPlaceholderLayout
    const vp = (lay && lay.width > 0 && lay.height > 0)
      ? { width: lay.width, height: lay.height, mode: 'external-placeholder' }
      : { ...(ts.extViewport || { width: 1280, height: 800 }), mode: 'external-placeholder' }
    const cx = Math.round(vp.width / 2)
    const cy = Math.round(vp.height / 2) + 28
    const focusBox = (lay && lay.buttons && lay.buttons.focus_foreground)
      || { x: cx - 110, y: cy - 14, w: 96, h: 28 }
    const closeBox = (lay && lay.buttons && lay.buttons.close_tab)
      || { x: cx + 4, y: cy - 14, w: 108, h: 28 }
    return { vp, focusBox, closeBox }
  }

  _buildExternalPlaceholderSnapshot(ts, check) {
    const reason = check.reason || 'bg_tab'
    const copyMap = {
      bg_tab: {
        title: '页面当前在后台标签页',
        statusText: '当前真实浏览器标签页处于浏览器后台（BG_TAB），画面与原网页交互已暂停。',
        canFocus: true
      },
      minimized: {
        title: '浏览器窗口已最小化',
        statusText: '当前真实浏览器标签页所属窗口已最小化（MINIMIZED），画面与原网页交互已暂停。',
        canFocus: true
      },
      restricted: {
        title: '页面受限（非插件问题）',
        statusText: '该页面是浏览器受限页（如 Edge 新标签页），浏览器禁止调试附着与画面抓取。',
        canFocus: false
      },
      extension_disconnected: {
        title: '真实浏览器扩展未连接',
        statusText: 'DSH AI Browser Relay 扩展当前已断开连接，无法继续控制该真实浏览器标签页。',
        canFocus: false
      },
      tab_closed: {
        title: '真实浏览器标签页已关闭',
        statusText: '用户在真实浏览器中已关闭该标签页，无法继续操作原网页。',
        canFocus: false
      }
    }
    const copy = copyMap[reason] || copyMap.bg_tab
    const { vp, focusBox, closeBox } = this._getExternalPlaceholderBoxes(ts)
    const items = []
    if (copy.canFocus) {
      items.push({
        tag: 'button',
        role: 'button',
        selector: 'button[data-dsh-ext-action="focus_foreground"]',
        text: '切回前台',
        box: focusBox
      })
    }
    items.push({
      tag: 'button',
      role: 'button',
      selector: 'button[data-dsh-ext-action="close_tab"]',
      text: '关闭此标签页',
      box: closeBox
    })
    const aiNotice = copy.canFocus
      ? `【仅 AI 可见】当前展示的是侧栏虚拟占位页，而非原网页内容。${copy.statusText}如果需要继续操作原网页，可以直接用 browser_act(action="click") 点击下方「切回前台」按钮（selector: button[data-dsh-ext-action="focus_foreground"]）；如果不再需要，可直接用 browser_act(action="click") 点击「关闭此标签页」按钮（selector: button[data-dsh-ext-action="close_tab"]）。`
      : `【仅 AI 可见】当前展示的是侧栏虚拟占位页，而非原网页内容。${copy.statusText}如果不再需要保留此侧栏标签页，可以直接用 browser_act(action="click") 点击下方「关闭此标签页」按钮（selector: button[data-dsh-ext-action="close_tab"]）。`
    return {
      source: 'external',
      pageId: ts.pageId,
      placeholder: true,
      available: false,
      reason,
      errorCode: check.errorCode,
      url: ts.savedUrl || '',
      title: copy.title,
      statusText: copy.statusText,
      aiNotice,
      scroll: { x: 0, y: 0, h: vp.height },
      viewport: vp,
      items
    }
  }

  _matchExternalPlaceholderStep(step, canFocus, ts) {
    if (!step || typeof step !== 'object') return null
    const action = String(step.action || '').trim()
    if (action === 'text') return 'read_text'
    if (action !== 'click') return null
    const sel = String(step.selector || '').trim().toLowerCase()
    const txt = String(step.text || step.name || '').trim()
    if (sel.includes('focus_foreground') || sel.includes('ext-focus-foreground') || txt.includes('切回前台')) {
      return canFocus ? 'focus_foreground' : null
    }
    if (sel.includes('close_tab') || sel.includes('ext-close-placeholder') || txt.includes('关闭此标签页') || txt.includes('关闭此占位标签页')) {
      return 'close_tab'
    }
    if (!sel && !txt && typeof step.x === 'number' && typeof step.y === 'number') {
      const { focusBox, closeBox } = this._getExternalPlaceholderBoxes(ts)
      const hit = (b) => b && step.x >= b.x && step.x <= b.x + b.w && step.y >= b.y && step.y <= b.y + b.h
      if (canFocus && hit(focusBox)) return 'focus_foreground'
      if (hit(closeBox)) return 'close_tab'
    }
    return null
  }

  async _externalSnapshot(s, ts, opts = {}) {
    const check = this._checkExternalActionable(s, ts, { consumeOnFail: true })
    if (!check.ok) {
      return this._buildExternalPlaceholderSnapshot(ts, check)
    }
    const vp = ts.extViewport || { width: 1280, height: 800 }
    await this.emitCursor(s.id, vp.width * 0.5, vp.height * 0.5, 'browser_snapshot · 读取页面', false, false, 'pointer')
    const data = await this.relayHub.rpc(ts.pageId, 'snapshot', {
      maxItems: clampInt(opts.maxItems, 10, 300, 120),
      selector: opts.selector ? String(opts.selector).trim() : '',
      includeScreenshot: !!opts.includeScreenshot
    })
    if (data && data.url) ts.savedUrl = data.url
    if (data && data.title) ts.lastTitle = data.title
    const rawItems = Array.isArray(data && data.items)
      ? data.items
      : (Array.isArray(data && data.elements) ? data.elements : [])
    const items = rawItems.map((it) => {
      if (!it || typeof it !== 'object') return it
      const b = it.box
      if (b && typeof b === 'object' && (b.w === undefined || b.h === undefined) && (b.width !== undefined || b.height !== undefined)) {
        const { width, height, ...restBox } = b
        return { ...it, box: { ...restBox, w: b.w ?? width, h: b.h ?? height } }
      }
      return it
    })
    const out = {
      source: 'external',
      pageId: ts.pageId,
      ...data,
      items,
      viewport: { ...(data?.viewport || vp), mode: 'external' }
    }
    delete out.elements
    if (opts.includeScreenshot && data && data.screenshotBase64) {
      mkdirSync(this.shotsDir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const outPath = join(this.shotsDir, `shot-ext-${stamp}.png`)
      writeFileSync(outPath, Buffer.from(data.screenshotBase64, 'base64'))
      delete out.screenshotBase64
      out.screenshotPath = outPath
    }
    return out
  }

  async _externalAct(s, ts, steps) {
    const virtualResults = []
    let startIdx = 0
    while (startIdx < steps.length) {
      const check = this._checkExternalActionable(s, ts, { consumeOnFail: true })
      if (check.ok) break
      const canFocus = check.reason === 'bg_tab' || check.reason === 'minimized'
      const step = steps[startIdx]
      const matched = this._matchExternalPlaceholderStep(step, canFocus, ts)
      if (!matched) {
        return check
      }
      if (matched === 'read_text') {
        const snap = this._buildExternalPlaceholderSnapshot(ts, check)
        virtualResults.push({
          index: startIdx,
          action: 'text',
          ok: true,
          text: `${snap.title}\n${snap.statusText}\n${snap.aiNotice}`
        })
        startIdx += 1
        continue
      }
      const { focusBox, closeBox } = this._getExternalPlaceholderBoxes(ts)
      if (matched === 'focus_foreground') {
        await this.emitCursor(s.id, focusBox.x + focusBox.w / 2, focusBox.y + focusBox.h / 2, 'browser_act · 点击 切回前台', true, 240, 'pointer')
        const res = await this.activateExternalTabForeground(s.id, ts.pageId)
        this._refreshExternalTabState(ts)
        if (!ts.extAvailable) {
          for (let i = 0; i < 5; i++) {
            await new Promise((r) => setTimeout(r, 40))
            this._refreshExternalTabState(ts)
            if (ts.extAvailable) break
          }
        }
        this.notifyFocusTab(s.id, ts.pageId)
        this._syncExternalWatch(ts)
        this.broadcastSessionStates(s.id)
        virtualResults.push({
          index: startIdx,
          action: 'click',
          ok: !!(res && res.ok !== false),
          virtualAction: 'focus_foreground',
          x: Math.round(focusBox.x + focusBox.w / 2),
          y: Math.round(focusBox.y + focusBox.h / 2),
          available: !!ts.extAvailable,
          visibility: ts.extVisibility || null
        })
        startIdx += 1
        continue
      }
      if (matched === 'close_tab') {
        await this.emitCursor(s.id, closeBox.x + closeBox.w / 2, closeBox.y + closeBox.h / 2, 'browser_act · 点击 关闭此标签页', true, 240, 'pointer')
        if (s.tabStates.length <= 1) {
          await this.closeSession(s.id)
        } else {
          await this._closeTabState(s, ts, true)
          if (s.aiControlledPageId) this.notifyFocusTab(s.id, s.aiControlledPageId)
        }
        virtualResults.push({
          index: startIdx,
          action: 'click',
          ok: true,
          virtualAction: 'close_tab',
          x: Math.round(closeBox.x + closeBox.w / 2),
          y: Math.round(closeBox.y + closeBox.h / 2)
        })
        return {
          ok: true,
          source: 'external',
          pageId: ts.pageId,
          externalClosedPlaceholderOnly: true,
          results: virtualResults
        }
      }
    }
    if (startIdx >= steps.length) {
      return {
        ok: virtualResults.every((r) => r.ok !== false),
        source: 'external',
        pageId: ts.pageId,
        url: ts.savedUrl || '',
        title: ts.lastTitle || '',
        results: virtualResults
      }
    }
    const remainingSteps = steps.slice(startIdx)
    // Resolve upload file paths locally before forwarding to extension DOM.setFileInputFiles,
    // Execute steps in exact order; rewrite Control+v / Meta+v paste combos to host clipboard
    // (Chromium/Quark extensions ignore CDP Input.dispatchKeyEvent commands:['paste']).
    // If a paste step has no selector, flush preceding steps first so focus clicks run before insertText.
    const allResults = []
    let lastRes = null
    let pendingBatch = []
    let batchStepOffset = 0
    const flushBatch = async () => {
      if (pendingBatch.length === 0) return
      const r = await this.relayHub.rpc(ts.pageId, 'act', { steps: pendingBatch, owner: s.id }, 60000)
      lastRes = r
      if (r && Array.isArray(r.results)) {
        for (let k = 0; k < r.results.length; k++) {
          allResults.push({ ...r.results[k], ...(pendingBatch[k]?.action === 'paste_text' ? { action: 'insertText' } : {}), index: batchStepOffset + k })
        }
      }
      batchStepOffset += pendingBatch.length
      pendingBatch = []
    }
    ts._extActRealtimeCursorCount = 0
    for (let si = 0; si < remainingSteps.length; si++) {
      const step = remainingSteps[si]
      if (step && (step.action === 'upload' || step.action === 'set_files')) {
        const rawFiles = step.files !== undefined ? step.files : step.file
        const list = Array.isArray(rawFiles) ? rawFiles : (rawFiles != null ? [rawFiles] : [])
        const resolvedPaths = list.map((p) => {
          const abs = resolve(String(p || '').trim())
          if (!existsSync(abs)) throw new Error(`File not found for upload: ${abs}`)
          return abs
        })
        pendingBatch.push({ ...step, files: resolvedPaths })
        continue
      }
      if (step?.action === 'insertText') {
        pendingBatch.push({ ...step, action: 'paste_text' })
        continue
      }
      if (step && step.action === 'press' && this._isPasteComboKey(step.key)) {
        const clipText = await this._readOsClipboardText()
        if (clipText !== null) {
          if (step.selector || step.role || step.text) {
            pendingBatch.push({
              ...step, action: 'fill',
              value: clipText
            })
            continue
          }
          await flushBatch()
          await this.relayHub.rpc(ts.pageId, 'input', { kind: 'insertText', text: clipText }, 15000)
          allResults.push({ index: batchStepOffset, action: 'press', ok: true, pastedFromClipboard: true })
          batchStepOffset += 1
          continue
        }
      }
      pendingBatch.push(step)
    }
    await flushBatch()
    const res = lastRes
      ? { ...lastRes, results: allResults }
      : { ok: true, results: allResults, url: ts.lastUrl || '', title: ts.lastTitle || '' }
    if (!(ts._extActRealtimeCursorCount > 0) && res && Array.isArray(res.results)) {
      const actionLabels = { click: '点击', hover: '悬停', fill: '输入', scroll: '滚动' }
      for (let i = 0; i < res.results.length; i++) {
        const r = res.results[i]
        if (!r || !Number.isFinite(Number(r.x)) || !Number.isFinite(Number(r.y))) continue
        const step = remainingSteps[i] || {}
        const actName = actionLabels[r.action] || String(r.action || '操作')
        const hint = String(step.text || step.selector || r.matched || '').trim().slice(0, 18)
        const label = hint ? `browser_act · ${actName} ${hint}` : `browser_act · ${actName}`
        const isClick = r.action === 'click'
        await this.emitCursor(s.id, Number(r.x), Number(r.y), label, isClick, false, 'pointer')
      }
    }
    if (res && res.url) ts.savedUrl = res.url
    if (res && res.title) ts.lastTitle = res.title
    this.broadcastTabState(s, ts)
    if (virtualResults.length && res && Array.isArray(res.results)) {
      const shifted = res.results.map((r, idx) => ({ ...r, index: startIdx + idx }))
      return {
        source: 'external',
        pageId: ts.pageId,
        ...res,
        results: [...virtualResults, ...shifted]
      }
    }
    return {
      source: 'external',
      pageId: ts.pageId,
      ...(res || { results: virtualResults })
    }
  }

  async _externalScreenshot(s, ts, opts = {}) {
    const check = this._checkExternalActionable(s, ts, { consumeOnFail: true })
    if (!check.ok) return check
    const res = await this.relayHub.rpc(ts.pageId, 'screenshot', { fullPage: !!opts.fullPage })
    if (!res || !res.dataBase64) {
      throw new Error('External browser screenshot returned empty data')
    }
    if (res.viewport?.width > 0 && res.viewport?.height > 0) ts.extViewport = { ...res.viewport }
    return { png: Buffer.from(res.dataBase64, 'base64'), url: res.url || ts.savedUrl || '', viewport: res.viewport }
  }

  _isPasteComboKey(rawKey) {
    const k = String(rawKey || '').trim().toLowerCase()
    return k === 'control+v' || k === 'ctrl+v' || k === 'meta+v' || k === 'cmd+v' || k === 'command+v'
  }

  async _readOsClipboardText() {
    const exec = (cmd, args) => new Promise((resolve) => {
      execFile(cmd, args, { windowsHide: true, timeout: 4000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
        if (err) return resolve(null)
        const s = String(stdout ?? '')
        resolve(s.replace(/\r?\n$/, ''))
      })
    })
    if (process.platform === 'win32') {
      return exec('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $t = Get-Clipboard -Raw -ErrorAction SilentlyContinue; if ($null -ne $t) { [Console]::Out.Write($t) }'
      ])
    }
    if (process.platform === 'darwin') {
      return exec('pbpaste', [])
    }
    const wl = await exec('wl-paste', ['--no-newline'])
    if (wl !== null) return wl
    return exec('xclip', ['-selection', 'clipboard', '-o'])
  }
}
