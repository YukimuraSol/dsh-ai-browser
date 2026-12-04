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
    this.page = null
    this.cdp = null
    this._launchPromise = null

    this.viewportMode = options.defaultViewportMode || 'follow'
    this.viewport = { width: 1280, height: 800 }
    this.followSize = { width: 960, height: 760 }

    this.aiBusy = false
    this.aiAction = ''
    this.humanTakeover = false
    this.aiCursor = { visible: false, x: 0, y: 0, label: '', mode: 'thinking', at: 0 }

    this.screencastActive = false
    this._lastFrameAt = 0
    this._lastPointerAt = 0
    this._thinkingTimer = null
    this._restoreFollowOnVisible = false
    this.lastFrame = null

    /** @type {Set<{ send: (obj: any) => void, sendBinary?: (buf: Buffer) => void, visible: boolean }>} */
    this.clients = new Set()
    this._setupPageListeners = this._setupPageListeners.bind(this)
  }

  getState() {
    let url = 'about:blank'
    let title = ''
    try {
      if (this.page && !this.page.isClosed()) {
        url = this.page.url() || 'about:blank'
      }
    } catch {}
    const pages = this.context ? this.context.pages().filter((p) => !p.isClosed()) : []
    return {
      running: !!(this.context && this.page && !this.page.isClosed()),
      url,
      title,
      tabCount: pages.length,
      activeTabIndex: this.page ? Math.max(0, pages.indexOf(this.page)) : 0,
      viewportMode: this.viewportMode,
      viewport: { ...this.viewport },
      aiBusy: this.aiBusy,
      aiAction: this.aiAction,
      humanTakeover: this.humanTakeover,
      sidebarVisible: this.hasVisibleClient(),
      clients: this.clients.size
    }
  }

  async getStatus() {
    const st = this.getState()
    if (this.page && !this.page.isClosed()) {
      st.title = await this.page.title().catch(() => '')
    }
    if (this.context) {
      const pages = this.context.pages().filter((p) => !p.isClosed())
      st.tabs = await Promise.all(pages.map(async (p, idx) => ({
        index: idx,
        active: p === this.page,
        url: p.url() || 'about:blank',
        title: await p.title().catch(() => '')
      })))
    } else {
      st.tabs = []
    }
    if (this.page && !this.page.isClosed()) {
      this.emitCursor(this.aiCursor.x || this.viewport.width * 0.5, this.aiCursor.y || 90, 'browser_status · 检查状态', false, false, 'pointer').catch(() => {})
    }
    return st
  }

  hideCursor() {
    if (this._thinkingTimer) {
      clearTimeout(this._thinkingTimer)
      this._thinkingTimer = null
    }
    if (!this.aiCursor.visible) return
    this.aiCursor.visible = false
    this.aiCursor.label = ''
    this.broadcast({ type: 'cursor', visible: false, x: this.aiCursor.x, y: this.aiCursor.y, label: '', mode: 'thinking', ripple: false })
  }

  emitThinking() {
    if (!this.aiCursor.visible || this.aiBusy || this.humanTakeover) return
    const elapsed = Date.now() - this._lastPointerAt
    if (elapsed < 650) {
      if (!this._thinkingTimer) {
        this._thinkingTimer = setTimeout(() => {
          this._thinkingTimer = null
          this.emitThinking()
        }, 650 - elapsed)
      }
      return
    }
    const x = this.aiCursor.x || Math.round(this.viewport.width / 2)
    const y = this.aiCursor.y || 90
    this.aiCursor = { visible: true, x, y, label: 'Thinking...', mode: 'thinking', at: Date.now() }
    this.broadcast({ type: 'cursor', visible: true, x, y, label: 'Thinking...', mode: 'thinking', ripple: false })
  }

  broadcast(payload) {
    for (const c of this.clients) {
      try { c.send(payload) } catch {}
    }
  }

  broadcastState() {
    this.broadcast({ type: 'state', ...this.getState() })
  }

  async emitCursor(x, y, label, ripple = false, glideWait = false, mode = 'pointer') {
    const prevX = this.aiCursor.x
    const prevY = this.aiCursor.y
    const cx = clampInt(x, 0, this.viewport.width, Math.round(this.viewport.width / 2))
    const cy = clampInt(y, 0, this.viewport.height, Math.round(this.viewport.height / 2))
    const dist = Math.hypot(cx - prevX, cy - prevY)
    if (mode === 'pointer') {
      this._lastPointerAt = Date.now()
      if (this._thinkingTimer) {
        clearTimeout(this._thinkingTimer)
        this._thinkingTimer = null
      }
    }
    this.aiCursor = { visible: true, x: cx, y: cy, label: String(label || ''), mode, at: Date.now() }
    this.broadcast({ type: 'cursor', visible: true, x: cx, y: cy, label: this.aiCursor.label, mode, ripple: !!ripple })
    if (glideWait && dist > 14 && this.page && !this.page.isClosed()) {
      await this.page.waitForTimeout(220)
    }
  }

  async _syncSidebarVisibilityFallback() {
    if (!this.hasVisibleClient()) {
      if (this.viewportMode === 'follow') {
        this._restoreFollowOnVisible = true
        await this.setViewportMode('desktop', null, { internalAutoFallback: true }).catch(() => {})
      }
    } else if (this._restoreFollowOnVisible && this.viewportMode === 'desktop') {
      this._restoreFollowOnVisible = false
      await this.setViewportMode('follow', null, { internalAutoFallback: true }).catch(() => {})
    }
  }

  addClient(client) {
    this.clients.add(client)
    try { client.send({ type: 'state', ...this.getState() }) } catch {}
    if (this.lastFrame && client.visible) {
      try { client.send({ type: 'frame', data: this.lastFrame.data, meta: this.lastFrame.meta }) } catch {}
    }
    this._syncSidebarVisibilityFallback().catch(() => {})
    this._syncScreencast().catch(() => {})
  }

  removeClient(client) {
    this.clients.delete(client)
    this._syncSidebarVisibilityFallback().catch(() => {})
    this._syncScreencast().catch(() => {})
  }

  setClientVisible(client, visible) {
    client.visible = !!visible
    if (client.visible && this.lastFrame) {
      try { client.send({ type: 'frame', data: this.lastFrame.data, meta: this.lastFrame.meta }) } catch {}
    }
    this._syncSidebarVisibilityFallback().catch(() => {})
    this._syncScreencast().catch(() => {})
  }

  hasVisibleClient() {
    for (const c of this.clients) {
      if (c.visible) return true
    }
    return false
  }

  async ensureStarted() {
    if (this.context && this.page && !this.page.isClosed()) {
      return this.page
    }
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
    const pages = this.context.pages()
    const firstPage = pages.length > 0 ? pages[0] : await this.context.newPage()
    this.context.on('page', async (newPage) => {
      try { await this._attachPage(newPage) } catch {}
    })
    await this._attachPage(firstPage)
    return this.page
  }

  _setupPageListeners(p) {
    p.on('framenavigated', (frame) => {
      if (p === this.page && frame === p.mainFrame()) this.broadcastState()
    })
    p.on('load', () => {
      if (p === this.page) this.broadcastState()
    })
    p.on('close', () => {
      if (p !== this.page) {
        this.broadcastState()
        return
      }
      const rest = this.context ? this.context.pages().filter((x) => !x.isClosed()) : []
      if (rest.length > 0) {
        this._attachPage(rest[rest.length - 1]).catch(() => {})
      } else {
        this.page = null
        this.cdp = null
        this.screencastActive = false
        this.broadcastState()
      }
    })
  }

  async _attachPage(p) {
    if (!p || p.isClosed()) return
    if (this.cdp && this.screencastActive) {
      this.screencastActive = false
      try { await this.cdp.send('Page.stopScreencast') } catch {}
    }
    this.page = p
    if (!p.__dshListenersAttached) {
      p.__dshListenersAttached = true
      this._setupPageListeners(p)
    }
    this.viewport = p.viewportSize() || this._resolveViewport()
    if (p.viewportSize()?.width !== this.viewport.width || p.viewportSize()?.height !== this.viewport.height) {
      await p.setViewportSize(this.viewport).catch(() => {})
    }
    this.cdp = await this.context.newCDPSession(p)
    this.cdp.on('Page.screencastFrame', async (ev) => {
      try {
        await this.cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId })
      } catch {}
      const now = Date.now()
      const minGap = Math.floor(1000 / this.maxFps)
      if (now - this._lastFrameAt < minGap) return
      this._lastFrameAt = now
      const meta = {
        width: ev.metadata?.deviceWidth || this.viewport.width,
        height: ev.metadata?.deviceHeight || this.viewport.height,
        timestamp: ev.metadata?.timestamp || now / 1000
      }
      const buf = Buffer.from(ev.data, 'base64')
      this.lastFrame = { data: ev.data, buf, meta }
      for (const c of this.clients) {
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

    this.broadcastState()
    await this._syncScreencast()
  }

  async manageTabs(action, index) {
    await this.ensureStarted()
    const pages = this.context.pages().filter((p) => !p.isClosed())
    if (action === 'list') {
      await this.emitCursor(this.aiCursor.x || this.viewport.width * 0.5, 24, 'browser_control · tab_list', false, false, 'pointer')
      return this.getStatus()
    }
    if (action === 'new') {
      await this.emitCursor(this.aiCursor.x || this.viewport.width * 0.5, 24, 'browser_control · tab_new', false, false, 'pointer')
      const np = await this.context.newPage()
      await this._attachPage(np)
      return this.getStatus()
    }
    if (action === 'switch') {
      await this.emitCursor(this.aiCursor.x || this.viewport.width * 0.5, 24, `browser_control · tab_switch #${index}`, false, false, 'pointer')
      const idx = clampInt(index, 0, Math.max(0, pages.length - 1), 0)
      const target = pages[idx]
      if (!target) throw new Error(`Tab index ${index} not found`)
      await target.bringToFront().catch(() => {})
      await this._attachPage(target)
      return this.getStatus()
    }
    if (action === 'close') {
      await this.emitCursor(this.aiCursor.x || this.viewport.width * 0.5, 24, 'browser_control · tab_close', false, false, 'pointer')
      const idx = index == null ? pages.indexOf(this.page) : clampInt(index, 0, Math.max(0, pages.length - 1), 0)
      const target = pages[idx]
      if (!target) throw new Error(`Tab index ${index} not found`)
      if (pages.length <= 1) {
        await this.close()
        return { closed: true, tabs: [] }
      }
      await target.close()
      return this.getStatus()
    }
    throw new Error(`Unsupported tab action: ${action}`)
  }

  async manageControl(action, opts = {}) {
    const act = String(action || '').trim()
    if (act === 'close') {
      return this.close()
    }
    if (act === 'viewport') {
      const vp = opts.viewport
      const customSize = (opts.width && opts.height) ? { width: opts.width, height: opts.height } : null
      const mode = customSize ? 'custom' : vp
      if (!mode) throw new Error('viewport ("follow" | "desktop" | "mobile") or width/height is required')
      if (this.page && !this.page.isClosed()) {
        await this.emitCursor(this.aiCursor.x || this.viewport.width * 0.5, 24, `browser_control · 视图 ${mode}`, false, false, 'pointer')
      }
      const res = await this.setViewportMode(mode, customSize)
      return { ...res, sidebarVisible: this.hasVisibleClient() }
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
      return this.manageTabs(tabMap[act], opts.index)
    }
    throw new Error(`Unsupported control action: ${action}`)
  }

  _resolveViewport() {
    if (this.viewportMode === 'desktop') return { ...VIEWPORT_PRESETS.desktop }
    if (this.viewportMode === 'mobile') return { ...VIEWPORT_PRESETS.mobile }
    if (!this.hasVisibleClient()) {
      this._restoreFollowOnVisible = true
      this.viewportMode = 'desktop'
      return { ...VIEWPORT_PRESETS.desktop }
    }
    return {
      width: clampInt(this.followSize.width, 320, 2560, 960),
      height: clampInt(this.followSize.height, 240, 1600, 760)
    }
  }

  async _syncScreencast() {
    if (!this.cdp || !this.page || this.page.isClosed()) return
    const want = this.hasVisibleClient()
    if (want && !this.screencastActive) {
      this.screencastActive = true
      try {
        await this.cdp.send('Page.startScreencast', {
          format: 'jpeg',
          quality: this.screencastQuality,
          maxWidth: 1600,
          maxHeight: 1200,
          everyNthFrame: 1
        })
      } catch {
        this.screencastActive = false
      }
    } else if (!want && this.screencastActive) {
      this.screencastActive = false
      try { await this.cdp.send('Page.stopScreencast') } catch {}
    }
  }

  async setViewportMode(mode, customSize, opts = {}) {
    let downgraded = false
    if (mode === 'desktop' || mode === 'mobile') {
      this.viewportMode = mode
      if (!opts.internalAutoFallback) this._restoreFollowOnVisible = false
    } else if (mode === 'follow') {
      if (!this.hasVisibleClient()) {
        this._restoreFollowOnVisible = true
        this.viewportMode = 'desktop'
        downgraded = true
      } else {
        this.viewportMode = 'follow'
        if (!opts.internalAutoFallback) this._restoreFollowOnVisible = false
      }
    }
    if (customSize && customSize.width && customSize.height) {
      const w = clampInt(customSize.width, 320, 2560, this.viewport.width)
      const h = clampInt(customSize.height, 240, 1600, this.viewport.height)
      if (this.viewportMode === 'follow') {
        this.followSize = { width: w, height: h }
      }
      if (mode === 'custom') {
        this._restoreFollowOnVisible = false
        this.viewportMode = 'custom'
        this.viewport = { width: w, height: h }
      }
    }
    const target = mode === 'custom' && customSize
      ? { width: clampInt(customSize.width, 320, 2560, 1280), height: clampInt(customSize.height, 240, 1600, 800) }
      : this._resolveViewport()

    const changed = target.width !== this.viewport.width || target.height !== this.viewport.height
    this.viewport = target
    if (this.page && !this.page.isClosed() && changed) {
      await this.page.setViewportSize(target)
    }
    this.broadcastState()
    const out = { ...this.viewport, mode: this.viewportMode }
    if (downgraded) {
      out.requestedMode = 'follow'
      out.downgraded = true
      out.reason = 'Sidebar is closed; automatically downgraded from follow to desktop (1440x900) until sidebar reopens.'
    }
    return out
  }

  setTakeover(flag) {
    this.humanTakeover = !!flag
    this.broadcastState()
  }

  async handleInput(msg) {
    if (!this.humanTakeover) return
    const page = await this.ensureStarted()
    if (!this.cdp || page.isClosed()) return
    const kind = msg.kind
    if (kind === 'mouse') {
      const x = clampInt(msg.x, 0, this.viewport.width, 0)
      const y = clampInt(msg.y, 0, this.viewport.height, 0)
      await this.cdp.send('Input.dispatchMouseEvent', {
        type: msg.eventType, // mousePressed | mouseReleased | mouseMoved
        x,
        y,
        button: msg.button || 'left',
        clickCount: msg.clickCount || (msg.eventType === 'mouseMoved' ? 0 : 1),
        modifiers: msg.modifiers || 0
      })
    } else if (kind === 'wheel') {
      const x = clampInt(msg.x, 0, this.viewport.width, 0)
      const y = clampInt(msg.y, 0, this.viewport.height, 0)
      await this.cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x,
        y,
        deltaX: Number(msg.deltaX) || 0,
        deltaY: Number(msg.deltaY) || 0,
        modifiers: msg.modifiers || 0
      })
    } else if (kind === 'key') {
      await this.cdp.send('Input.dispatchKeyEvent', {
        type: msg.eventType, // keyDown | keyUp | rawKeyDown | char
        key: msg.key || '',
        code: msg.code || '',
        text: msg.text || undefined,
        windowsVirtualKeyCode: msg.keyCode || 0,
        modifiers: msg.modifiers || 0
      })
    } else if (kind === 'insertText' && typeof msg.text === 'string' && msg.text.length > 0) {
      await this.cdp.send('Input.insertText', { text: msg.text })
    }
  }

  async _withAiLock(label, fn) {
    if (this.humanTakeover) {
      throw new Error('Browser is currently in manual human takeover mode. Ask the user to release takeover before continuing.')
    }
    this.aiBusy = true
    this.aiAction = label
    this.broadcastState()
    try {
      return await fn()
    } finally {
      this.aiBusy = false
      this.aiAction = ''
      this.broadcastState()
    }
  }

  async open(url, opts = {}) {
    return this._withAiLock(`open ${url}`, async () => {
      if (opts.viewport) {
        if (typeof opts.viewport === 'string') {
          await this.setViewportMode(opts.viewport)
        } else if (typeof opts.viewport === 'object' && opts.viewport.width && opts.viewport.height) {
          await this.setViewportMode('custom', opts.viewport)
        }
      }
      const page = await this.ensureStarted()
      let targetUrl = String(url || '').trim()
      if (!targetUrl) throw new Error('url is required')
      if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(targetUrl)) targetUrl = 'https://' + targetUrl
      await this.emitCursor(this.viewport.width * 0.5, 42, `browser_open · ${targetUrl.slice(0, 24)}`, false, true, 'pointer')
      const waitUntil = opts.waitUntil || 'domcontentloaded'
      const timeout = clampInt(opts.timeoutMs, 1000, 60000, 20000)
      const resp = await page.goto(targetUrl, { waitUntil, timeout })
      this.broadcastState()
      return {
        url: page.url(),
        title: await page.title().catch(() => ''),
        status: resp ? resp.status() : null,
        viewport: { ...this.viewport, mode: this.viewportMode }
      }
    })
  }

  async navigateNav(action) {
    const page = await this.ensureStarted()
    if (action === 'back') await page.goBack({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {})
    else if (action === 'forward') await page.goForward({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {})
    else if (action === 'reload') await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {})
    this.broadcastState()
    return { url: page.url(), title: await page.title().catch(() => '') }
  }

  async snapshot(opts = {}) {
    return this._withAiLock('snapshot', async () => {
      const page = await this.ensureStarted()
      await this.emitCursor(this.aiCursor.x || this.viewport.width * 0.5, this.aiCursor.y || 90, 'browser_snapshot · 读取页面', false, false, 'pointer')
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
        const shot = await this._capturePng(false)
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

  async act(steps = []) {
    if (!Array.isArray(steps) || steps.length === 0) {
      throw new Error('steps must be a non-empty array')
    }
    return this._withAiLock(`act (${steps.length} steps)`, async () => {
      const page = await this.ensureStarted()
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
              await this.emitCursor(step.x, step.y, 'browser_act · 点击坐标', true, true, 'pointer')
              await page.mouse.click(step.x, step.y)
            } else {
              const loc = this._resolveLocator(page, step)
              const b = await loc.boundingBox({ timeout: Math.min(timeout, 2500) }).catch(() => null)
              if (b) await this.emitCursor(b.x + b.width / 2, b.y + b.height / 2, targetDesc ? `browser_act · 点击 ${targetDesc}` : 'browser_act · 点击元素', true, true, 'pointer')
              await loc.click({ timeout })
            }
            results.push({ index: i, action, ok: true, ms: Date.now() - t0 })
          } else if (action === 'fill') {
            const loc = this._resolveLocator(page, step)
            const b = await loc.boundingBox({ timeout: Math.min(timeout, 2500) }).catch(() => null)
            if (b) await this.emitCursor(b.x + b.width / 2, b.y + b.height / 2, targetDesc ? `browser_act · 输入 ${targetDesc}` : 'browser_act · 输入文本', false, true, 'pointer')
            await loc.fill(String(step.value ?? ''), { timeout })
            results.push({ index: i, action, ok: true, ms: Date.now() - t0 })
          } else if (action === 'press') {
            const key = String(step.key || 'Enter')
            await this.emitCursor(this.aiCursor.x || this.viewport.width * 0.5, this.aiCursor.y || this.viewport.height * 0.5, `browser_act · 按键 ${key}`, false, false, 'pointer')
            if (step.selector || step.role || step.text) {
              await this._resolveLocator(page, step).press(key, { timeout })
            } else {
              await page.keyboard.press(key)
            }
            results.push({ index: i, action, ok: true, ms: Date.now() - t0 })
          } else if (action === 'hover') {
            const loc = this._resolveLocator(page, step)
            const b = await loc.boundingBox({ timeout: Math.min(timeout, 2500) }).catch(() => null)
            if (b) await this.emitCursor(b.x + b.width / 2, b.y + b.height / 2, targetDesc ? `browser_act · 悬停 ${targetDesc}` : 'browser_act · 悬停元素', false, true, 'pointer')
            await loc.hover({ timeout })
            results.push({ index: i, action, ok: true, ms: Date.now() - t0 })
          } else if (action === 'scroll') {
            const dx = Number(step.dx) || 0
            const dy = Number(step.dy) || 400
            await this.emitCursor(this.viewport.width * 0.5, this.viewport.height * 0.5, dy >= 0 ? 'browser_act · 向下滚动' : 'browser_act · 向上滚动', false, true, 'pointer')
            if (step.selector) {
              await page.locator(step.selector).first().evaluate((el, d) => el.scrollBy(d.dx, d.dy), { dx, dy })
            } else {
              await page.mouse.wheel(dx, dy)
            }
            results.push({ index: i, action, ok: true, ms: Date.now() - t0 })
          } else if (action === 'wait') {
            await this.emitCursor(this.aiCursor.x || this.viewport.width * 0.5, this.aiCursor.y || 120, 'browser_act · 等待响应', false, false, 'pointer')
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
            if (box) await this.emitCursor(box.x + box.width / 2, box.y + box.height / 2, targetDesc ? `browser_act · 测量 ${targetDesc}` : 'browser_act · 测量坐标', false, true, 'pointer')
            results.push({ index: i, action, ok: true, box, ms: Date.now() - t0 })
          } else if (action === 'text') {
            const loc = this._resolveLocator(page, step)
            const b = await loc.boundingBox({ timeout: Math.min(timeout, 2500) }).catch(() => null)
            if (b) await this.emitCursor(b.x + b.width / 2, b.y + b.height / 2, targetDesc ? `browser_act · 读取 ${targetDesc}` : 'browser_act · 读取文本', false, true, 'pointer')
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
      this.broadcastState()
      return {
        url: page.url(),
        title: await page.title().catch(() => ''),
        results
      }
    })
  }

  async _capturePng(fullPage, customPath) {
    const page = await this.ensureStarted()
    mkdirSync(this.shotsDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const outPath = customPath ? resolve(customPath) : join(this.shotsDir, `shot-${stamp}.png`)
    await page.screenshot({ path: outPath, fullPage: !!fullPage })
    return { path: outPath, url: page.url(), viewport: { ...this.viewport } }
  }

  async screenshot(opts = {}) {
    return this._withAiLock('screenshot', async () => {
      await this.emitCursor(this.aiCursor.x || this.viewport.width * 0.5, this.aiCursor.y || 90, 'browser_screenshot · 截图', false, false, 'pointer')
      return this._capturePng(!!opts.fullPage, opts.path)
    })
  }

  async close() {
    this.hideCursor()
    this.screencastActive = false
    this.lastFrame = null
    const ctx = this.context
    this.context = null
    this.page = null
    this.cdp = null
    if (ctx) {
      try { await ctx.close() } catch {}
    }
    this.broadcastState()
    return { closed: true }
  }

  async dispose() {
    await this.close()
    this.clients.clear()
  }
}
