import { createRequire } from 'node:module'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const DEFAULT_EXECUTABLE_PATH = 'D:\\OpenCode\\playwright-browsers\\chromium-1248\\chrome-win64\\chrome.exe'
const DEFAULT_PLAYWRIGHT_PATH = 'D:\\cursor编程文件\\工作区1相关\\工作区1\\node_modules\\playwright-core'

export const VIEWPORT_PRESETS = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 }
}

function clampInt(n, min, max, fallback) {
  const v = Math.round(Number(n))
  if (!Number.isFinite(v)) return fallback
  return Math.max(min, Math.min(max, v))
}

function loadPlaywright(playwrightPath) {
  const req = createRequire(import.meta.url)
  const candidates = []
  if (playwrightPath) candidates.push(playwrightPath)
  candidates.push(DEFAULT_PLAYWRIGHT_PATH, 'playwright-core', 'playwright')
  let lastErr = null
  for (const id of candidates) {
    try {
      const mod = req(id)
      if (mod && mod.chromium) return mod
    } catch (err) {
      lastErr = err
    }
  }
  throw new Error(`Unable to resolve playwright-core: ${lastErr ? lastErr.message : 'not found'}`)
}

export class BrowserManager {
  constructor(options = {}) {
    this.executablePath = options.executablePath || DEFAULT_EXECUTABLE_PATH
    this.playwrightPath = options.playwrightPath || DEFAULT_PLAYWRIGHT_PATH
    this.profileDir = options.profileDir || join(process.cwd(), 'ai-browser-profile')
    this.shotsDir = options.shotsDir || join(process.cwd(), 'ai-browser-shots')
    this.screencastQuality = clampInt(options.screencastQuality, 25, 95, 75)
    this.maxFps = clampInt(options.maxFps, 1, 30, 15)

    this.context = null
    this._launchPromise = null
    this._claimedPages = new WeakSet()

    /** @type {Map<string, any>} */
    this.sessions = new Map()
    /** @type {Set<{ send: (obj: any) => void }>} */
    this.controlClients = new Set()
    /** @type {Set<string>} */
    this._pendingAutoOpens = new Set()

    // Single global viewport state shared across all sessions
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
        pages: [],
        activePage: null,
        cdp: null,
        screencastActive: false,
        _lastFrameAt: 0,
        lastFrame: null,
        clients: new Set(),
        aiBusy: false,
        aiAction: '',
        humanTakeover: false,
        agentRunning: false,
        aiCursor: { visible: false, x: 0, y: 0, label: '', mode: 'thinking', at: 0 },
        _lastPointerAt: 0,
        _thinkingTimer: null,
        _suspendTimer: null,
        _startPromise: null,
        savedUrl: '',
        sidebarOpen: false
      }
      this.sessions.set(sid, s)
    }
    return s
  }

  _alivePages(s) {
    s.pages = s.pages.filter((p) => p && !p.isClosed())
    return s.pages
  }

  getOpenSidebarCount() {
    let count = 0
    for (const s of this.sessions.values()) {
      if (s.sidebarOpen || this._hasVisibleClient(s)) count++
    }
    return count
  }

  _resolveViewport() {
    if (this.viewportMode === 'desktop') return { ...VIEWPORT_PRESETS.desktop }
    if (this.viewportMode === 'mobile') return { ...VIEWPORT_PRESETS.mobile }
    if (this.viewportMode === 'custom') return { ...this.viewport }
    // follow mode: keep viewportMode === 'follow', degrade effective size to desktop when 0 sidebars are open
    if (this.getOpenSidebarCount() === 0) {
      return { ...VIEWPORT_PRESETS.desktop }
    }
    return {
      width: clampInt(this.followSize.width, 320, 2560, 960),
      height: clampInt(this.followSize.height, 240, 1600, 760)
    }
  }

  getState(sessionId = '__default__') {
    const s = this._getSession(sessionId)
    const pages = this._alivePages(s)
    let url = 'about:blank'
    try {
      if (s.activePage && !s.activePage.isClosed()) {
        url = s.activePage.url() || 'about:blank'
      } else if (s.savedUrl) {
        url = s.savedUrl
      }
    } catch {}
    const openSidebarCount = this.getOpenSidebarCount()
    return {
      sessionId: s.id,
      running: !!(this.context && s.activePage && !s.activePage.isClosed()),
      suspended: !!(s.savedUrl && (!s.activePage || s.activePage.isClosed())),
      url,
      title: '',
      tabCount: pages.length,
      activeTabIndex: s.activePage ? Math.max(0, pages.indexOf(s.activePage)) : 0,
      viewportMode: this.viewportMode,
      viewport: { ...this.viewport },
      degradedToDesktop: this.viewportMode === 'follow' && openSidebarCount === 0,
      followSizeInitialized: this._hasFollowSize,
      openSidebarCount,
      aiBusy: s.aiBusy,
      aiAction: s.aiAction,
      humanTakeover: s.humanTakeover,
      agentRunning: s.agentRunning,
      sidebarVisible: Array.from(s.clients).some((c) => c.visible),
      clients: s.clients.size
    }
  }

  async getStatus(sessionId = '__default__') {
    const s = this._getSession(sessionId)
    const st = this.getState(sessionId)
    if (s.activePage && !s.activePage.isClosed()) {
      st.title = await s.activePage.title().catch(() => '')
    }
    const pages = this._alivePages(s)
    st.tabs = await Promise.all(pages.map(async (p, idx) => ({
      index: idx,
      active: p === s.activePage,
      url: p.url() || 'about:blank',
      title: await p.title().catch(() => '')
    })))
    if (s.activePage && !s.activePage.isClosed() && s.agentRunning) {
      this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, s.aiCursor.y || 90, 'browser_status · 检查状态', false, false, 'pointer').catch(() => {})
    }
    return st
  }

  broadcastSession(sessionId, payload) {
    const s = this._getSession(sessionId)
    for (const c of s.clients) {
      try { c.send(payload) } catch {}
    }
  }

  broadcastState(sessionId) {
    this.broadcastSession(sessionId, { type: 'state', ...this.getState(sessionId) })
  }

  broadcastAllStates() {
    for (const sid of this.sessions.keys()) {
      this.broadcastState(sid)
    }
  }

  addControlClient(client) {
    this.controlClients.add(client)
    if (this._pendingAutoOpens.size > 0) {
      for (const sid of this._pendingAutoOpens) {
        try { client.send({ type: 'auto-open', sessionId: sid }) } catch {}
      }
      this._pendingAutoOpens.clear()
    }
  }

  removeControlClient(client) {
    this.controlClients.delete(client)
  }

  notifyAutoOpen(sessionId) {
    const sid = String(sessionId || '__default__')
    if (!sid || sid === '__default__') return
    const s = this._getSession(sid)
    if (!s.sidebarOpen) {
      s.sidebarOpen = true
      this._scheduleSidebarViewportSync()
    }
    if (this.controlClients.size === 0) {
      this._pendingAutoOpens.add(sid)
      return
    }
    for (const c of this.controlClients) {
      try { c.send({ type: 'auto-open', sessionId: sid }) } catch {}
    }
  }

  setSidebarClosed(sessionId) {
    const sid = String(sessionId || '__default__')
    const s = this._getSession(sid)
    if (!s.sidebarOpen) return
    s.sidebarOpen = false
    this._scheduleSuspendCheck(sid)
    this._scheduleSidebarViewportSync()
  }

  setAgentRunning(sessionId, running) {
    const s = this._getSession(sessionId)
    const next = !!running
    if (s.agentRunning === next) return
    s.agentRunning = next
    if (!next) {
      this.hideCursor(sessionId)
    }
    this._scheduleSuspendCheck(sessionId)
    this.broadcastState(sessionId)
  }

  async emitCursor(sessionId, x, y, label, ripple = false, glideWait = false, mode = 'pointer') {
    const s = this._getSession(sessionId)
    if (!s.agentRunning || s.humanTakeover) return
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
    this.broadcastSession(sessionId, { type: 'cursor', visible: true, x: cx, y: cy, label: s.aiCursor.label, mode, ripple: !!ripple })
    if (glideWait && dist > 14 && s.activePage && !s.activePage.isClosed()) {
      await s.activePage.waitForTimeout(220)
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
    this.broadcastSession(sessionId, { type: 'cursor', visible: false, x: s.aiCursor.x, y: s.aiCursor.y, label: '', mode: 'thinking', ripple: false })
  }

  emitReasoning(sessionId) {
    const s = this._getSession(sessionId)
    if (!s.agentRunning || s.aiBusy || s.humanTakeover) return
    if (!s.activePage || s.activePage.isClosed()) return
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
    this.broadcastSession(sessionId, { type: 'cursor', visible: true, x, y, label: 'Thinking...', mode: 'thinking', ripple: false })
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
        s.lastFrame = null
        if (s.activePage && !s.activePage.isClosed()) {
          await s.activePage.setViewportSize(target).catch(() => {})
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

  addClient(sessionId, client) {
    const s = this._getSession(sessionId)
    s.clients.add(client)
    if (client.visible) s.sidebarOpen = true
    this._scheduleSuspendCheck(sessionId)
    this._scheduleSidebarViewportSync()
    if (s.lastFrame && client.visible) {
      try { client.send({ type: 'frame', data: s.lastFrame.data, meta: s.lastFrame.meta }) } catch {}
    }
    this._syncScreencast(s).catch(() => {})
  }

  removeClient(sessionId, client) {
    const s = this._getSession(sessionId)
    s.clients.delete(client)
    this._scheduleSuspendCheck(sessionId)
    this._scheduleSidebarViewportSync()
    this._syncScreencast(s).catch(() => {})
  }

  setClientVisible(sessionId, client, visible) {
    const s = this._getSession(sessionId)
    client.visible = !!visible
    if (client.visible) s.sidebarOpen = true
    this._scheduleSuspendCheck(sessionId)
    this._scheduleSidebarViewportSync()
    if (client.visible && s.lastFrame) {
      try { client.send({ type: 'frame', data: s.lastFrame.data, meta: s.lastFrame.meta }) } catch {}
    }
    this._syncScreencast(s).catch(() => {})
  }

  _scheduleSuspendCheck(sessionId) {
    const s = this._getSession(sessionId)
    if (s.agentRunning || s.aiBusy || this._hasVisibleClient(s)) {
      if (s._suspendTimer) {
        clearTimeout(s._suspendTimer)
        s._suspendTimer = null
      }
      return
    }
    if (this._alivePages(s).length === 0) return
    if (!s._suspendTimer) {
      s._suspendTimer = setTimeout(() => {
        s._suspendTimer = null
        this._suspendSession(sessionId).catch(() => {})
      }, 3000)
    }
  }

  async _suspendSession(sessionId) {
    const s = this._getSession(sessionId)
    if (s.agentRunning || s.aiBusy || this._hasVisibleClient(s)) return
    if (s.activePage && !s.activePage.isClosed()) {
      try {
        const cur = s.activePage.url()
        if (cur && cur !== 'about:blank') s.savedUrl = cur
      } catch {}
    }
    s.screencastActive = false
    s.lastFrame = null
    const toClose = [...s.pages]
    s.pages = []
    s.activePage = null
    s.cdp = null
    for (const p of toClose) {
      if (p && !p.isClosed()) {
        try { await p.close() } catch {}
      }
    }
    this.broadcastState(sessionId)
    let anyAlive = false
    for (const entry of this.sessions.values()) {
      if (this._alivePages(entry).length > 0) {
        anyAlive = true
        break
      }
    }
    if (!anyAlive && this.context) {
      const ctx = this.context
      this.context = null
      try { await ctx.close() } catch {}
    }
  }

  _hasVisibleClient(s) {
    for (const c of s.clients) {
      if (c.visible) return true
    }
    return false
  }

  async _ensureContext() {
    if (this.context) return this.context
    if (this._launchPromise) return this._launchPromise
    this._launchPromise = this._launch().finally(() => {
      this._launchPromise = null
    })
    return this._launchPromise
  }

  async _launch() {
    const pw = loadPlaywright(this.playwrightPath)
    mkdirSync(this.profileDir, { recursive: true })
    mkdirSync(this.shotsDir, { recursive: true })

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
    if (this.executablePath && existsSync(this.executablePath)) {
      launchOpts.executablePath = this.executablePath
    }

    this.context = await pw.chromium.launchPersistentContext(this.profileDir, launchOpts)
    return this.context
  }

  async ensureStarted(sessionId = '__default__', opts = {}) {
    const s = this._getSession(sessionId)
    if (s._suspendTimer) {
      clearTimeout(s._suspendTimer)
      s._suspendTimer = null
    }
    if (this.context && s.activePage && !s.activePage.isClosed()) {
      return s.activePage
    }
    if (s._startPromise) return s._startPromise
    s._startPromise = (async () => {
      const ctx = await this._ensureContext()
      const existing = this._alivePages(s)
      if (existing.length > 0) {
        const p = existing[existing.length - 1]
        await this._attachPage(s, p)
        return p
      }
      const unclaimed = ctx.pages().find((p) => !p.isClosed() && !this._claimedPages.has(p))
      const page = unclaimed || await ctx.newPage()
      this._claimedPages.add(page)
      s.pages.push(page)
      await this._attachPage(s, page)
      if (!opts.skipRestoreUrl && s.savedUrl && s.savedUrl !== 'about:blank') {
        await page.goto(s.savedUrl, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {})
      }
      return page
    })().finally(() => {
      s._startPromise = null
    })
    return s._startPromise
  }

  _setupPageListeners(s, p) {
    p.on('framenavigated', (frame) => {
      if (p === s.activePage && frame === p.mainFrame()) this.broadcastState(s.id)
    })
    p.on('load', () => {
      if (p === s.activePage) this.broadcastState(s.id)
    })
    p.on('popup', async (popupPage) => {
      try {
        this._claimedPages.add(popupPage)
        s.pages.push(popupPage)
        await this._attachPage(s, popupPage)
      } catch {}
    })
    p.on('close', () => {
      const rest = this._alivePages(s)
      if (p !== s.activePage) {
        this.broadcastState(s.id)
        return
      }
      if (rest.length > 0) {
        this._attachPage(s, rest[rest.length - 1]).catch(() => {})
      } else {
        s.activePage = null
        s.cdp = null
        s.screencastActive = false
        this.broadcastState(s.id)
      }
    })
  }

  async _attachPage(s, p) {
    if (!p || p.isClosed()) return
    if (s.cdp && s.screencastActive) {
      s.screencastActive = false
      try { await s.cdp.send('Page.stopScreencast') } catch {}
    }
    s.activePage = p
    if (!p.__dshListenersAttached) {
      p.__dshListenersAttached = true
      this._setupPageListeners(s, p)
    }
    const targetVp = this._resolveViewport()
    this.viewport = targetVp
    const curVp = p.viewportSize()
    if (!curVp || curVp.width !== targetVp.width || curVp.height !== targetVp.height) {
      await p.setViewportSize(targetVp).catch(() => {})
    }
    s.cdp = await this.context.newCDPSession(p)
    s.cdp.on('Page.screencastFrame', async (ev) => {
      try {
        await s.cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId })
      } catch {}
      const now = Date.now()
      const minGap = Math.floor(1000 / this.maxFps)
      if (now - s._lastFrameAt < minGap) return
      s._lastFrameAt = now
      const meta = {
        width: ev.metadata?.deviceWidth || this.viewport.width,
        height: ev.metadata?.deviceHeight || this.viewport.height,
        timestamp: ev.metadata?.timestamp || now / 1000
      }
      const buf = Buffer.from(ev.data, 'base64')
      s.lastFrame = { data: ev.data, buf, meta }
      for (const c of s.clients) {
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

    this.broadcastState(s.id)
    await this._syncScreencast(s)
  }

  async _syncScreencast(s) {
    if (!s.cdp || !s.activePage || s.activePage.isClosed()) return
    const want = this._hasVisibleClient(s)
    if (want && !s.screencastActive) {
      s.screencastActive = true
      try {
        await s.cdp.send('Page.startScreencast', {
          format: 'jpeg',
          quality: this.screencastQuality,
          maxWidth: 1600,
          maxHeight: 1200,
          everyNthFrame: 1
        })
      } catch {
        s.screencastActive = false
      }
    } else if (!want && s.screencastActive) {
      s.screencastActive = false
      try { await s.cdp.send('Page.stopScreencast') } catch {}
    }
  }

  async manageTabs(sessionId, action, index) {
    const s = this._getSession(sessionId)
    await this.ensureStarted(sessionId)
    const pages = this._alivePages(s)
    if (action === 'list') {
      await this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, 24, 'browser_control · tab_list', false, false, 'pointer')
      return this.getStatus(sessionId)
    }
    if (action === 'new') {
      await this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, 24, 'browser_control · tab_new', false, false, 'pointer')
      const np = await this.context.newPage()
      this._claimedPages.add(np)
      s.pages.push(np)
      await this._attachPage(s, np)
      return this.getStatus(sessionId)
    }
    if (action === 'switch') {
      await this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, 24, `browser_control · tab_switch #${index}`, false, false, 'pointer')
      const idx = clampInt(index, 0, Math.max(0, pages.length - 1), 0)
      const target = pages[idx]
      if (!target) throw new Error(`Tab index ${index} not found`)
      await target.bringToFront().catch(() => {})
      await this._attachPage(s, target)
      return this.getStatus(sessionId)
    }
    if (action === 'close') {
      await this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, 24, 'browser_control · tab_close', false, false, 'pointer')
      const idx = index == null ? pages.indexOf(s.activePage) : clampInt(index, 0, Math.max(0, pages.length - 1), 0)
      const target = pages[idx]
      if (!target) throw new Error(`Tab index ${index} not found`)
      if (pages.length <= 1) {
        await this.closeSession(sessionId)
        return { closed: true, tabs: [] }
      }
      await target.close()
      return this.getStatus(sessionId)
    }
    throw new Error(`Unsupported tab action: ${action}`)
  }

  async setViewportMode(mode, customSize, opts = {}) {
    if (mode === 'desktop' || mode === 'mobile' || mode === 'follow') {
      this.viewportMode = mode
    }
    if (customSize && customSize.width && customSize.height) {
      const w = clampInt(customSize.width, 320, 2560, this.viewport.width)
      const h = clampInt(customSize.height, 240, 1600, this.viewport.height)
      if (this.viewportMode === 'follow') {
        if (!opts.initOnly || !this._hasFollowSize) {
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
    const act = String(action || '').trim()
    if (act === 'close') {
      return this.closeSession(sessionId)
    }
    if (act === 'viewport') {
      const vp = opts.viewport
      const customSize = (opts.width && opts.height) ? { width: opts.width, height: opts.height } : null
      const mode = customSize ? 'custom' : vp
      if (!mode) throw new Error('viewport ("follow" | "desktop" | "mobile") or width/height is required')
      if (s.activePage && !s.activePage.isClosed()) {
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
      tab_close: 'close',
      close_tab: 'close'
    }
    if (tabMap[act]) {
      return this.manageTabs(sessionId, tabMap[act], opts.index)
    }
    throw new Error(`Unsupported control action: ${action}`)
  }

  setTakeover(sessionId, flag) {
    const s = this._getSession(sessionId)
    s.humanTakeover = !!flag
    if (s.humanTakeover) this.hideCursor(sessionId)
    this.broadcastState(sessionId)
  }

  async handleInput(sessionId, msg) {
    const s = this._getSession(sessionId)
    if (!s.humanTakeover) return
    const page = await this.ensureStarted(sessionId)
    if (!s.cdp || page.isClosed()) return
    const kind = msg.kind
    if (kind === 'mouse') {
      const x = clampInt(msg.x, 0, this.viewport.width, 0)
      const y = clampInt(msg.y, 0, this.viewport.height, 0)
      await s.cdp.send('Input.dispatchMouseEvent', {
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
      await s.cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x,
        y,
        deltaX: Number(msg.deltaX) || 0,
        deltaY: Number(msg.deltaY) || 0,
        modifiers: msg.modifiers || 0
      })
    } else if (kind === 'key') {
      await s.cdp.send('Input.dispatchKeyEvent', {
        type: msg.eventType,
        key: msg.key || '',
        code: msg.code || '',
        text: msg.text || undefined,
        windowsVirtualKeyCode: msg.keyCode || 0,
        modifiers: msg.modifiers || 0
      })
    } else if (kind === 'insertText' && typeof msg.text === 'string' && msg.text.length > 0) {
      await s.cdp.send('Input.insertText', { text: msg.text })
    }
  }

  async _withAiLock(sessionId, label, fn) {
    const s = this._getSession(sessionId)
    if (s.humanTakeover) {
      throw new Error('Browser is currently in manual human takeover mode. Ask the user to release takeover before continuing.')
    }
    s.aiBusy = true
    s.aiAction = label
    this.broadcastState(sessionId)
    try {
      return await fn(s)
    } finally {
      s.aiBusy = false
      s.aiAction = ''
      this.broadcastState(sessionId)
    }
  }

  async open(sessionId, url, opts = {}) {
    return this._withAiLock(sessionId, `open ${url}`, async (s) => {
      if (opts.viewport) {
        if (typeof opts.viewport === 'string') {
          await this.setViewportMode(opts.viewport)
        } else if (typeof opts.viewport === 'object' && opts.viewport.width && opts.viewport.height) {
          await this.setViewportMode('custom', opts.viewport)
        }
      }
      const page = await this.ensureStarted(sessionId, { skipRestoreUrl: true })
      if (!opts.fromUi) {
        this.notifyAutoOpen(sessionId)
      }
      let targetUrl = String(url || '').trim()
      if (!targetUrl) throw new Error('url is required')
      if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(targetUrl)) targetUrl = 'https://' + targetUrl
      await this.emitCursor(sessionId, this.viewport.width * 0.5, 42, `browser_open · ${targetUrl.slice(0, 24)}`, false, true, 'pointer')
      const waitUntil = opts.waitUntil || 'domcontentloaded'
      const timeout = clampInt(opts.timeoutMs, 1000, 60000, 20000)
      const resp = await page.goto(targetUrl, { waitUntil, timeout })
      this.broadcastState(sessionId)
      return {
        url: page.url(),
        title: await page.title().catch(() => ''),
        status: resp ? resp.status() : null,
        viewport: { ...this.viewport, mode: this.viewportMode }
      }
    })
  }

  async navigateNav(sessionId, action) {
    const page = await this.ensureStarted(sessionId)
    if (action === 'back') await page.goBack({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {})
    else if (action === 'forward') await page.goForward({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {})
    else if (action === 'reload') await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {})
    this.broadcastState(sessionId)
    return { url: page.url(), title: await page.title().catch(() => '') }
  }

  async snapshot(sessionId, opts = {}) {
    return this._withAiLock(sessionId, 'snapshot', async (s) => {
      const page = await this.ensureStarted(sessionId, { skipRestoreUrl: true })
      await this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, s.aiCursor.y || 90, 'browser_snapshot · 读取页面', false, false, 'pointer')
      const maxItems = clampInt(opts.maxItems, 10, 300, 120)
      const data = await page.evaluate((limit) => {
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
        const nodes = document.querySelectorAll('a,button,input,select,textarea,[role="button"],[role="tab"],[role="link"],[tabindex]')
        const items = []
        for (const el of nodes) {
          if (items.length >= limit) break
          if (!isVisible(el)) continue
          const r = el.getBoundingClientRect()
          const text = (el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 80)
          const item = {
            tag: el.tagName.toLowerCase(),
            selector: cssHint(el),
            text,
            box: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
          }
          const roleAttr = el.getAttribute('role')
          if (roleAttr) item.role = roleAttr
          items.push(item)
        }
        return {
          title: document.title || '',
          url: location.href,
          scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY), h: document.documentElement.scrollHeight },
          items
        }
      }, maxItems)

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

  _resolveLocator(page, step, visibleOnly = true) {
    let loc
    if (step.selector) loc = page.locator(step.selector)
    else if (step.role) loc = page.getByRole(step.role, step.name ? { name: step.name } : undefined)
    else if (step.text) loc = page.getByText(step.text, { exact: !!step.exact })
    else throw new Error(`Step "${step.action}" requires selector, role, or text`)
    if (visibleOnly && typeof loc.filter === 'function') {
      return loc.filter({ visible: true }).first()
    }
    return loc.first()
  }

  async act(sessionId, steps = []) {
    if (!Array.isArray(steps) || steps.length === 0) {
      throw new Error('steps must be a non-empty array')
    }
    return this._withAiLock(sessionId, `act (${steps.length} steps)`, async (s) => {
      const page = await this.ensureStarted(sessionId, { skipRestoreUrl: true })
      const results = []
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i] || {}
        const action = String(step.action || '').trim()
        const timeout = clampInt(step.timeoutMs, 500, 30000, 10000)
        const t0 = Date.now()
        try {
          const targetDesc = String(step.text || step.name || step.selector || '').slice(0, 24)
          if (action === 'click') {
            if (typeof step.x === 'number' && typeof step.y === 'number' && !step.selector && !step.text && !step.role) {
              await this.emitCursor(sessionId, step.x, step.y, 'browser_act · 点击坐标', true, true, 'pointer')
              await page.mouse.click(step.x, step.y)
            } else {
              const loc = this._resolveLocator(page, step)
              const b = await loc.boundingBox({ timeout: Math.min(timeout, 2500) }).catch(() => null)
              if (b) await this.emitCursor(sessionId, b.x + b.width / 2, b.y + b.height / 2, targetDesc ? `browser_act · 点击 ${targetDesc}` : 'browser_act · 点击元素', true, true, 'pointer')
              await loc.click({ timeout })
            }
            results.push({ index: i, action, ok: true, ms: Date.now() - t0 })
          } else if (action === 'fill') {
            const loc = this._resolveLocator(page, step)
            const b = await loc.boundingBox({ timeout: Math.min(timeout, 2500) }).catch(() => null)
            if (b) await this.emitCursor(sessionId, b.x + b.width / 2, b.y + b.height / 2, targetDesc ? `browser_act · 输入 ${targetDesc}` : 'browser_act · 输入文本', false, true, 'pointer')
            await loc.fill(String(step.value ?? ''), { timeout })
            results.push({ index: i, action, ok: true, ms: Date.now() - t0 })
          } else if (action === 'press') {
            const key = String(step.key || 'Enter')
            await this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, s.aiCursor.y || this.viewport.height * 0.5, `browser_act · 按键 ${key}`, false, false, 'pointer')
            if (step.selector || step.role || step.text) {
              await this._resolveLocator(page, step).press(key, { timeout })
            } else {
              await page.keyboard.press(key)
            }
            results.push({ index: i, action, ok: true, ms: Date.now() - t0 })
          } else if (action === 'hover') {
            const loc = this._resolveLocator(page, step)
            const b = await loc.boundingBox({ timeout: Math.min(timeout, 2500) }).catch(() => null)
            if (b) await this.emitCursor(sessionId, b.x + b.width / 2, b.y + b.height / 2, targetDesc ? `browser_act · 悬停 ${targetDesc}` : 'browser_act · 悬停元素', false, true, 'pointer')
            await loc.hover({ timeout })
            results.push({ index: i, action, ok: true, ms: Date.now() - t0 })
          } else if (action === 'scroll') {
            const dx = Number(step.dx) || 0
            const dy = Number(step.dy) || 400
            await this.emitCursor(sessionId, this.viewport.width * 0.5, this.viewport.height * 0.5, dy >= 0 ? 'browser_act · 向下滚动' : 'browser_act · 向上滚动', false, true, 'pointer')
            if (step.selector) {
              await page.locator(step.selector).first().evaluate((el, d) => el.scrollBy(d.dx, d.dy), { dx, dy })
            } else {
              await page.mouse.wheel(dx, dy)
            }
            results.push({ index: i, action, ok: true, ms: Date.now() - t0 })
          } else if (action === 'wait') {
            await this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, s.aiCursor.y || 120, 'browser_act · 等待响应', false, false, 'pointer')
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
            if (box) await this.emitCursor(sessionId, box.x + box.width / 2, box.y + box.height / 2, targetDesc ? `browser_act · 测量 ${targetDesc}` : 'browser_act · 测量坐标', false, true, 'pointer')
            results.push({ index: i, action, ok: true, box, ms: Date.now() - t0 })
          } else if (action === 'text') {
            const loc = this._resolveLocator(page, step)
            const b = await loc.boundingBox({ timeout: Math.min(timeout, 2500) }).catch(() => null)
            if (b) await this.emitCursor(sessionId, b.x + b.width / 2, b.y + b.height / 2, targetDesc ? `browser_act · 读取 ${targetDesc}` : 'browser_act · 读取文本', false, true, 'pointer')
            const text = await loc.innerText({ timeout })
            results.push({ index: i, action, ok: true, text: text.slice(0, 500), ms: Date.now() - t0 })
          } else {
            throw new Error(`Unsupported action: ${action}`)
          }
        } catch (err) {
          results.push({ index: i, action, ok: false, error: err.message, ms: Date.now() - t0 })
          if (step.stopOnError !== false) break
        }
      }
      this.broadcastState(sessionId)
      return {
        url: page.url(),
        title: await page.title().catch(() => ''),
        results
      }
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
    return this._withAiLock(sessionId, 'screenshot', async (s) => {
      await this.emitCursor(sessionId, s.aiCursor.x || this.viewport.width * 0.5, s.aiCursor.y || 90, 'browser_screenshot · 截图', false, false, 'pointer')
      return this._capturePng(sessionId, !!opts.fullPage, opts.path)
    })
  }

  async closeSession(sessionId = '__default__') {
    const s = this._getSession(sessionId)
    if (s._suspendTimer) {
      clearTimeout(s._suspendTimer)
      s._suspendTimer = null
    }
    s.savedUrl = ''
    s.sidebarOpen = false
    this.hideCursor(sessionId)
    s.screencastActive = false
    s.lastFrame = null
    const toClose = [...s.pages]
    s.pages = []
    s.activePage = null
    s.cdp = null
    for (const p of toClose) {
      if (p && !p.isClosed()) {
        try { await p.close() } catch {}
      }
    }
    this.broadcastState(sessionId)
    let anyAlive = false
    for (const entry of this.sessions.values()) {
      if (this._alivePages(entry).length > 0) {
        anyAlive = true
        break
      }
    }
    if (!anyAlive && this.context) {
      const ctx = this.context
      this.context = null
      try { await ctx.close() } catch {}
    }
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
  }
}
