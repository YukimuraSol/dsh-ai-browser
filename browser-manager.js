import { createRequire } from 'node:module'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const VIEWPORT_PRESETS = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 }
}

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
    this.browserSource = null
    this.screencastQuality = clampInt(options.screencastQuality, 25, 95, 75)
    this.maxFps = clampInt(options.maxFps, 1, 30, 15)
    /** 宿主回调：AI 丢了某个标签页的控制权（用户点中断控制 / 关闭该页）时调用，见 _notifyControlLost。 */
    this.onControlLost = typeof options.onControlLost === 'function' ? options.onControlLost : null

    this.context = null
    this._launchPromise = null
    this._claimedPages = new WeakSet()
    this._nextPageSeq = 1

    /** @type {Map<string, any>} */
    this.sessions = new Map()
    /** @type {Set<{ send: (obj: any) => void }>} */
    this.controlClients = new Set()
    /** @type {Map<string, any>} */
    this._pendingControlEvents = new Map()

    // Single global viewport state shared across all sessions and tabs
    this.viewportMode = options.defaultViewportMode || 'follow'
    this.followSize = { width: 960, height: 760 }
    this._hasFollowSize = false
    this._degradeTimer = null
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

  _newTabState(s, pageId) {
    const id = pageId || `p${this._nextPageSeq++}`
    const ts = {
      pageId: id,
      page: null,
      cdp: null,
      screencastActive: false,
      _lastFrameAt: 0,
      lastFrame: null,
      clients: new Set(),
      sidebarOpen: false,
      savedUrl: '',
      lastTitle: '',
      _suspendTimer: null,
      _startPromise: null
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

  _resolveViewport() {
    if (this.viewportMode === 'desktop') return { ...VIEWPORT_PRESETS.desktop }
    if (this.viewportMode === 'mobile') return { ...VIEWPORT_PRESETS.mobile }
    if (this.viewportMode === 'custom') return { ...this.viewport }
    if (this.getOpenSidebarCount() === 0) {
      return { ...VIEWPORT_PRESETS.desktop }
    }
    return {
      width: clampInt(this.followSize.width, 180, 2560, 960),
      height: clampInt(this.followSize.height, 180, 1600, 760)
    }
  }

  getState(sessionId = '__default__', pageId = null) {
    const s = this._getSession(sessionId)
    const ts = (pageId ? this._getTabState(s, pageId) : null) || this._getDisplayTabState(s)
    let url = 'about:blank'
    try {
      if (this._isPageAlive(ts)) {
        url = ts.page.url() || 'about:blank'
      } else if (ts && ts.savedUrl) {
        url = ts.savedUrl
      }
    } catch {}
    const openSidebarCount = this.getOpenSidebarCount()
    const activeIndex = ts ? Math.max(0, s.tabStates.indexOf(ts)) : 0
    return {
      sessionId: s.id,
      pageId: ts ? ts.pageId : null,
      /** 会话里当前由 AI 接管的标签页 id；null = 没有接管页。 */
      aiControlledPageId: s.aiControlledPageId,
      /** 兼容旧字段名：语义已对齐到 aiControlledPageId。 */
      activePageId: s.aiControlledPageId,
      /** 本条状态所属的这个标签页是否正处于 AI 接管中。 */
      aiControlled: !!(ts && ts.pageId === s.aiControlledPageId),
      running: this._isPageAlive(ts),
      suspended: !!(ts && ts.savedUrl && !this._isPageAlive(ts)),
      url,
      title: ts && ts.lastTitle ? ts.lastTitle : '',
      tabCount: s.tabStates.length,
      activeTabIndex: activeIndex,
      viewportMode: this.viewportMode,
      viewport: { ...this.viewport },
      degradedToDesktop: this.viewportMode === 'follow' && openSidebarCount === 0,
      followSizeInitialized: this._hasFollowSize,
      openSidebarCount,
      aiBusy: s.aiBusy,
      aiAction: s.aiAction,
      agentRunning: s.agentRunning,
      sidebarVisible: ts ? this._hasVisibleClient(ts) : false,
      clients: ts ? ts.clients.size : 0,
      browserSource: this.browserSource
    }
  }

  async getStatus(sessionId = '__default__') {
    const s = this._getSession(sessionId)
    const activeTs = this._getDisplayTabState(s)
    const st = this.getState(sessionId, activeTs ? activeTs.pageId : null)
    if (this._isPageAlive(activeTs)) {
      st.title = await activeTs.page.title().catch(() => '')
    }
    st.tabs = await Promise.all(s.tabStates.map(async (ts, idx) => ({
      index: idx,
      pageId: ts.pageId,
      active: ts.pageId === s.aiControlledPageId,
      aiControlled: ts.pageId === s.aiControlledPageId,
      running: this._isPageAlive(ts),
      url: this._isPageAlive(ts) ? (ts.page.url() || 'about:blank') : (ts.savedUrl || 'about:blank'),
      title: this._isPageAlive(ts) ? await ts.page.title().catch(() => '') : ''
    })))
    if (this._isPageAlive(activeTs) && s.agentRunning) {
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

  addControlClient(client) {
    this.controlClients.add(client)
    if (this._pendingControlEvents.size > 0) {
      for (const ev of this._pendingControlEvents.values()) {
        try { client.send(ev) } catch {}
      }
      this._pendingControlEvents.clear()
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
    if (!ts.sidebarOpen) {
      ts.sidebarOpen = true
      this._scheduleSidebarViewportSync()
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
    if (!ts) return
    ts.sidebarOpen = false
    if (opts.forceClose || ts.clients.size === 0) {
      // Explicit tab close (x button): destroy tabState & page immediately so it won't resurrect later
      await this._closeTabState(s, ts, false, { fromUser: true })
    } else {
      this._scheduleSuspendCheck(s, ts)
    }
    this._scheduleSidebarViewportSync()
  }

  setAgentRunning(sessionId, running) {
    const s = this._getSession(sessionId)
    const next = !!running
    if (s.agentRunning === next) return
    s.agentRunning = next
    if (!next) {
      this.hideCursor(sessionId)
      this._releaseMouseIfHeld(s).catch(() => {})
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
    const cx = clampInt(x, 0, this.viewport.width, Math.round(this.viewport.width / 2))
    const cy = clampInt(y, 0, this.viewport.height, Math.round(this.viewport.height / 2))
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
    if (waitMs > 0 && dist > 14 && this._isPageAlive(ts)) {
      await ts.page.waitForTimeout(waitMs)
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
    if (!this._isPageAlive(ts)) return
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
    const x = s.aiCursor.x || Math.round(this.viewport.width / 2)
    const y = s.aiCursor.y || 90
    s.aiCursor = { visible: true, x, y, label: 'Thinking...', mode: 'thinking', at: Date.now() }
    this._broadcastTab(ts, { type: 'cursor', pageId: ts.pageId, visible: true, x, y, label: 'Thinking...', mode: 'thinking', ripple: false })
  }

  async _syncAllSessionsViewport() {
    if (this._degradeTimer) {
      clearTimeout(this._degradeTimer)
      this._degradeTimer = null
    }
    const target = this._resolveViewport()
    const changed = target.width !== this.viewport.width || target.height !== this.viewport.height
    this.viewport = target
    if (changed) {
      for (const s of this.sessions.values()) {
        for (const ts of s.tabStates) {
          ts.lastFrame = null
          if (this._isPageAlive(ts)) {
            await ts.page.setViewportSize(target).catch(() => {})
          }
        }
      }
    }
    this.broadcastAllStates()
  }

  _scheduleSidebarViewportSync() {
    if (this.viewportMode === 'follow' && this.getOpenSidebarCount() === 0) {
      if (!this._degradeTimer) {
        this._degradeTimer = setTimeout(() => {
          this._degradeTimer = null
          this._syncAllSessionsViewport().catch(() => {})
        }, 150)
      }
      return
    }
    this._syncAllSessionsViewport().catch(() => {})
  }

  /**
   * Bind a WebSocket sidebar tab client to a specific pageId (or allocate a free/new tabState).
   * Returns the bound pageId.
   */
  addClient(sessionId, pageId, client, opts = {}) {
    const s = this._getSession(sessionId)
    let ts = pageId ? this._getTabState(s, pageId) : null
    if (!ts) {
      if (opts.newTab) {
        ts = this._newTabState(s)
      } else {
        // Reuse an unbound tabState if one exists (e.g. first manual open), otherwise mint a new tabState
        ts = s.tabStates.find((t) => t.clients.size === 0 && !t.sidebarOpen)
          || (pageId ? this._newTabState(s, pageId) : this._newTabState(s))
      }
    }
    client.pageId = ts.pageId
    ts.clients.add(client)
    if (client.visible) ts.sidebarOpen = true
    this._scheduleSuspendCheck(s, ts)
    this._scheduleSidebarViewportSync()
    if (ts.lastFrame && client.visible) {
      try { client.send({ type: 'frame', data: ts.lastFrame.data, meta: ts.lastFrame.meta }) } catch {}
    }
    this._syncScreencast(ts).catch(() => {})
    return ts.pageId
  }

  removeClient(sessionId, client) {
    const s = this._getSession(sessionId)
    const ts = this._getTabState(s, client.pageId)
    if (!ts) return
    ts.clients.delete(client)
    this._scheduleSuspendCheck(s, ts)
    this._scheduleSidebarViewportSync()
    this._syncScreencast(ts).catch(() => {})
  }

  setClientVisible(sessionId, client, visible) {
    const s = this._getSession(sessionId)
    const ts = this._getTabState(s, client.pageId)
    if (!ts) return
    client.visible = !!visible
    if (client.visible) ts.sidebarOpen = true
    this._scheduleSuspendCheck(s, ts)
    this._scheduleSidebarViewportSync()
    if (client.visible && ts.lastFrame) {
      try { client.send({ type: 'frame', data: ts.lastFrame.data, meta: ts.lastFrame.meta }) } catch {}
    }
    this._syncScreencast(ts).catch(() => {})
  }

  _scheduleSuspendCheck(s, ts) {
    if (!ts) return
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
    ts.screencastActive = false
    ts.lastFrame = null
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
      ignoreHTTPSErrors: true,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-first-run',
        '--no-default-browser-check'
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
    p.on('close', () => {
      if (p !== ts.page) return
      ts.page = null
      ts.cdp = null
      ts.screencastActive = false
      this.broadcastTabState(s, ts)
    })
    p.on('crash', () => {
      if (p !== ts.page) return
      ts.page = null
      ts.cdp = null
      ts.screencastActive = false
      this.broadcastTabState(s, ts)
    })
  }

  async _attachPage(s, ts, p) {
    if (!p || p.isClosed()) return
    if (ts.cdp && ts.screencastActive) {
      ts.screencastActive = false
      try { await ts.cdp.send('Page.stopScreencast') } catch {}
    }
    ts.page = p
    if (!p.__dshListenersAttached) {
      p.__dshListenersAttached = true
      this._setupPageListeners(s, ts, p)
    }
    const targetVp = this._resolveViewport()
    this.viewport = targetVp
    const curVp = p.viewportSize()
    if (!curVp || curVp.width !== targetVp.width || curVp.height !== targetVp.height) {
      await p.setViewportSize(targetVp).catch(() => {})
    }
    ts.cdp = await this.context.newCDPSession(p)
    ts.cdp.on('Page.screencastFrame', async (ev) => {
      try {
        await ts.cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId })
      } catch {}
      const now = Date.now()
      const minGap = Math.floor(1000 / this.maxFps)
      if (now - ts._lastFrameAt < minGap) return
      ts._lastFrameAt = now
      const meta = {
        width: ev.metadata?.deviceWidth || this.viewport.width,
        height: ev.metadata?.deviceHeight || this.viewport.height,
        timestamp: ev.metadata?.timestamp || now / 1000
      }
      const buf = Buffer.from(ev.data, 'base64')
      ts.lastFrame = { data: ev.data, buf, meta }
      for (const c of ts.clients) {
        if (!c.visible) continue
        try {
          if (typeof c.sendBinary === 'function') {
            c.sendBinary(buf)
          } else {
            c.send({ type: 'frame', data: ev.data, meta })
          }
        } catch {}
      }
    })

    this.broadcastTabState(s, ts)
    await this._syncScreencast(ts)
  }

  async _syncScreencast(ts) {
    if (!ts || !ts.cdp || !this._isPageAlive(ts)) return
    const want = this._hasVisibleClient(ts)
    if (want && !ts.screencastActive) {
      ts.screencastActive = true
      try {
        await ts.cdp.send('Page.startScreencast', {
          format: 'jpeg',
          quality: this.screencastQuality,
          maxWidth: 1600,
          maxHeight: 1200,
          everyNthFrame: 1
        })
      } catch {
        ts.screencastActive = false
      }
    } else if (!want && ts.screencastActive) {
      ts.screencastActive = false
      try { await ts.cdp.send('Page.stopScreencast') } catch {}
    }
  }

  async _closeTabState(s, ts, notifyUi = true, opts = {}) {
    if (!ts) return
    const wasControlled = s.aiControlledPageId === ts.pageId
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
    ts.savedUrl = ''
    ts.sidebarOpen = false
    ts.screencastActive = false
    ts.lastFrame = null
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
      // 接管一个已有标签页（用户手动开的、或此前被收回的）。index 为 tab_list 的 0-based 索引，也可直接给 pageId。
      let target = null
      let idx = -1
      if (pageId) {
        target = this._getTabState(s, pageId)
        idx = target ? s.tabStates.indexOf(target) : -1
      } else {
        idx = clampInt(index, 0, Math.max(0, s.tabStates.length - 1), 0)
        target = s.tabStates[idx]
      }
      if (!target) throw new Error(`Tab ${pageId ? ('pageId ' + pageId) : ('index ' + index)} not found`)
      s.aiControlledPageId = target.pageId
      await this.ensureStarted(sessionId, { pageId: target.pageId })
      this.notifyFocusTab(sessionId, target.pageId)
      this.broadcastSessionStates(sessionId)
      await this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, 24, `browser_control · tab_${action} #${idx}`, false, false, 'pointer')
      return this.getStatus(sessionId)
    }
    if (action === 'close') {
      const idx = index == null ? s.tabStates.findIndex((t) => t.pageId === s.aiControlledPageId) : clampInt(index, 0, Math.max(0, s.tabStates.length - 1), 0)
      const target = s.tabStates[idx]
      if (!target) throw new Error(`Tab index ${index} not found`)
      await this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, 24, 'browser_control · tab_close', false, false, 'pointer')
      if (s.tabStates.length <= 1) {
        await this.closeSession(sessionId)
        return { closed: true, tabs: [] }
      }
      await this._closeTabState(s, target, true)
      if (s.aiControlledPageId) this.notifyFocusTab(sessionId, s.aiControlledPageId)
      return this.getStatus(sessionId)
    }
    throw new Error(`Unsupported tab action: ${action}`)
  }

  async setViewportMode(mode, customSize, opts = {}) {
    if (opts.client && opts.client.visible === false) {
      return { ...this.viewport, mode: this.viewportMode, ignored: 'hidden-client' }
    }
    if (mode === 'desktop' || mode === 'mobile' || mode === 'follow') {
      this.viewportMode = mode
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
    await this._syncAllSessionsViewport()
    return {
      ...this.viewport,
      mode: this.viewportMode,
      degradedToDesktop: this.viewportMode === 'follow' && this.getOpenSidebarCount() === 0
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

  async _openInner(s, sessionId, url, opts = {}) {
      if (opts.viewport) {
        if (typeof opts.viewport === 'string') {
          await this.setViewportMode(opts.viewport)
        } else if (typeof opts.viewport === 'object' && opts.viewport.width && opts.viewport.height) {
          await this.setViewportMode('custom', opts.viewport)
        }
      }
      const existingTs = (opts.pageId ? this._getTabState(s, opts.pageId) : null)
        || this._getAiControlledTabState(s)
        || this._newTabState(s, opts.pageId)
      if (!opts.fromUi) {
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
    const page = await this.ensureStarted(sessionId, { pageId, fromUi: true })
    if (action === 'back') await page.goBack({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {})
    else if (action === 'forward') await page.goForward({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {})
    else if (action === 'reload') await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {})
    const ts = this._getTabState(s, pageId)
    if (ts) this.broadcastTabState(s, ts)
    return { url: page.url(), title: await page.title().catch(() => '') }
  }

  async snapshot(sessionId, opts = {}) {
    if (!this._getAiControlledTabState(this._getSession(sessionId))) {
      return { ok: false, message: NO_AI_CONTROL_MESSAGE }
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
        result.screenshotPath = shot.path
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
      loc = page.getByRole(step.role, step.name ? { name: step.name } : undefined)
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
    if (!this._getAiControlledTabState(this._getSession(sessionId))) {
      return { ok: false, message: NO_AI_CONTROL_MESSAGE }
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
          const defaultTimeout = action === 'wait' ? 4500 : 1000
          const timeout = clampInt(step.timeoutMs, 300, 30000, defaultTimeout)
          const t0 = Date.now()
          try {
            const targetDesc = String(step.text || step.name || step.selector || '').slice(0, 24)
          if (action === 'click') {
            if (typeof step.x === 'number' && typeof step.y === 'number' && !step.selector && !step.text && !step.role) {
              await this.emitCursor(sessionId, step.x, step.y, 'browser_act · 点击坐标', true, glideMs, 'pointer')
              await page.mouse.click(step.x, step.y)
            } else {
              const loc = this._resolveLocator(page, step)
              const b = await loc.boundingBox({ timeout })
              if (!b) throw new Error(`Visible element not found for click: ${targetDesc || '(unknown)'}`)
              if (await loc.isDisabled({ timeout: 200 }).catch(() => false)) {
                throw new Error(`Element is disabled for click: ${targetDesc || '(unknown)'}`)
              }
              await this.emitCursor(sessionId, b.x + b.width / 2, b.y + b.height / 2, targetDesc ? `browser_act · 点击 ${targetDesc}` : 'browser_act · 点击元素', true, glideMs, 'pointer')
              await loc.click({ timeout })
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
          } else if (action === 'scroll') {
            const dx = Number(step.dx) || 0
            const dy = Number(step.dy) || 400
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

  async _capturePng(sessionId, fullPage, customPath) {
    const page = await this.ensureStarted(sessionId)
    mkdirSync(this.shotsDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const outPath = customPath ? resolve(customPath) : join(this.shotsDir, `shot-${stamp}.png`)
    await page.screenshot({ path: outPath, fullPage: !!fullPage })
    return { path: outPath, url: page.url(), viewport: { ...this.viewport } }
  }

  async screenshot(sessionId, opts = {}) {
    if (!this._getAiControlledTabState(this._getSession(sessionId))) {
      return { ok: false, message: NO_AI_CONTROL_MESSAGE }
    }
    return this._withAiLock(sessionId, 'screenshot', async (s) => {
      await this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, s.aiCursor.y || 90, 'browser_screenshot · 截图', false, false, 'pointer')
      return this._capturePng(sessionId, !!opts.fullPage, opts.path)
    })
  }

  async closeSession(sessionId = '__default__') {
    const s = this._getSession(sessionId)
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
    if (this._degradeTimer) {
      clearTimeout(this._degradeTimer)
      this._degradeTimer = null
    }
    for (const sid of Array.from(this.sessions.keys())) {
      await this.closeSession(sid).catch(() => {})
    }
    if (this.context) {
      const ctx = this.context
      this.context = null
      try { await ctx.close() } catch {}
    }
    this.sessions.clear()
    this.controlClients.clear()
    this._pendingControlEvents.clear()
  }
}
