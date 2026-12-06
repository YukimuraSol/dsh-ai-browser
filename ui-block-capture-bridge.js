/**
 * Optional soft-linked bridge from dsh-ai-browser's currently loaded/alive pages
 * to dsh-ui-block's agent capture hub (/ui-blocks/agent/poll & /result).
 *
 * Design principles:
 * - Zero hard dependency on dsh-ui-block: if dsh-ui-block's extractor.js is not
 *   present or /ui-blocks/agent/poll returns 404, the bridge stays dormant.
 * - Strictly respects dsh-ai-browser's live-page lifecycle: only reports pages
 *   that are ALREADY alive (foreground visible OR active agent session). Never
 *   wakes suspended tabs and stops polling when 0 pages are alive.
 * - Executes dsh-ui-block's own extractor.js directly on the live Playwright
 *   page (no Chrome extension installation, no foreground tab-stealing).
 */
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))

const INSTANCE_NAME = 'ai-browser'
const POLL_MS = 1500
const TABS_FULL_MS = 30000
const DISABLED_RETRY_MS = 30000
const FETCH_MAX_BYTES = 16 * 1024 * 1024
const FETCH_TIMEOUT_MS = 15000

const BAD_SCHEME = /^(chrome|edge|brave|opera|vivaldi|devtools|about|view-source|chrome-extension|moz-extension|safari-extension|chrome-search):/i
const STORE = /^https?:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore|microsoftedge\.microsoft\.com\/addons|addons\.mozilla\.org)/i
const PDF = /\.pdf([?#]|$)/i

function capturable(url) {
  const s = String(url || '')
  if (!s) return { ok: false, reason: '该标签还没有 URL（可能在加载中）' }
  const m = /^([a-z0-9+.-]+):/i.exec(s)
  const scheme = m ? m[1].toLowerCase() : ''
  if (BAD_SCHEME.test(s)) return { ok: false, reason: '浏览器内部页或扩展页（' + scheme + '://）不是 DOM 页面' }
  if (STORE.test(s)) return { ok: false, reason: '扩展商店页不允许注入脚本' }
  if (scheme === 'http' || scheme === 'https') {
    if (PDF.test(s)) return { ok: false, reason: '内嵌 PDF 不是 DOM 页面' }
    return { ok: true }
  }
  if (scheme === 'file') {
    if (PDF.test(s)) return { ok: false, reason: '本地 PDF 不是 DOM 页面' }
    return { ok: true }
  }
  return { ok: false, reason: '不支持的协议：' + (scheme || '未知') }
}

function tabsTag(tabs) {
  let hash = 0
  for (const tab of tabs) {
    hash = (hash * 31 + tab.tabId) | 0
    hash = (hash * 31 + String(tab.url).length) | 0
    hash = (hash * 31 + (tab.focused ? 1 : 0)) | 0
  }
  return tabs.length + '-' + (hash >>> 0).toString(36)
}

function findExtractorPath(dshHome) {
  const candidates = [
    join(__dirname, '..', 'dsh-ui-block', 'extension-capture', 'extractor.js'),
    join(dshHome, 'profiles', 'web', '.dsh-launcher-plugin-bodies', 'dsh-ui-block', 'extension-capture', 'extractor.js'),
    join(dshHome, 'profiles', 'web', 'node_modules', 'dsh-ui-block', 'extension-capture', 'extractor.js')
  ]
  for (const p of candidates) {
    try {
      if (existsSync(p)) return p
    } catch {}
  }
  return null
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store'
  })
  let json = null
  try { json = await res.json() } catch {}
  return { status: res.status, json }
}

export class UiBlockCaptureBridge {
  constructor({ manager, getPort, dshHome }) {
    this.manager = manager
    this.getPort = getPort
    this.dshHome = dshHome
    this.disposed = false
    this.timer = null
    this.busy = false
    this.hadReportedTabs = false
    this.lastFull = null
    this.backoffUntil = 0
    this.extractorPath = null
    this.extractorCache = { path: '', mtimeMs: 0, source: '' }
    this.nextTabId = 10001
    this.keyToTabId = new Map()
    this.exposedPages = new WeakSet()
    this.lastPollAt = 0
    this.lastReportedCount = 0
    this.lastTaskId = null
    this.lastError = ''
  }

  getStatus() {
    return {
      enabled: Boolean(this.extractorPath),
      port: Number(this.getPort && this.getPort()) || 0,
      hadReportedTabs: this.hadReportedTabs,
      lastPollAt: this.lastPollAt,
      lastReportedCount: this.lastReportedCount,
      lastTaskId: this.lastTaskId,
      lastError: this.lastError
    }
  }

  start() {
    if (this.disposed) return
    this.extractorPath = findExtractorPath(this.dshHome)
    if (!this.extractorPath) return
    this._schedule(800)
  }

  dispose() {
    this.disposed = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  _schedule(ms) {
    if (this.disposed) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      this._tick().catch(() => {})
    }, ms)
  }

  _tabIdFor(sessionId, pageId) {
    const key = `${sessionId}::${pageId}`
    let id = this.keyToTabId.get(key)
    if (!id) {
      id = this.nextTabId++
      this.keyToTabId.set(key, id)
    }
    return id
  }

  async _collectAliveTabs() {
    const alive = this.manager.listAliveTabs()
    const rows = []
    for (const item of alive) {
      const tabId = this._tabIdFor(item.sessionId, item.pageId)
      const url = String(item.url || '')
      let title = ''
      try { title = await item.page.title() } catch {}
      const c = capturable(url)
      const row = {
        tabId,
        url,
        title: String(title || ''),
        focused: !!item.focused,
        capturable: c.ok,
        _item: item
      }
      if (!c.ok) row.reason = c.reason
      rows.push(row)
    }
    return rows
  }

  async _loadExtractorSource() {
    const p = this.extractorPath || findExtractorPath(this.dshHome)
    if (!p) throw new Error('未找到 dsh-ui-block 的 extractor.js')
    this.extractorPath = p
    const st = await stat(p)
    if (this.extractorCache.path === p && this.extractorCache.mtimeMs === st.mtimeMs && this.extractorCache.source) {
      return this.extractorCache.source
    }
    const source = await readFile(p, 'utf8')
    this.extractorCache = { path: p, mtimeMs: st.mtimeMs, source }
    return source
  }

  async _ensureFetchBridge(page) {
    if (this.exposedPages.has(page)) return
    this.exposedPages.add(page)
    await page.exposeFunction('__dshAiBrowserCaptureFetch', async (url, maxBytes) => {
      const cap = Number(maxBytes) > 0 ? Number(maxBytes) : FETCH_MAX_BYTES
      try {
        const res = await page.context().request.get(String(url), {
          timeout: FETCH_TIMEOUT_MS,
          maxRedirects: 5
        })
        const status = res.status()
        if (status < 200 || status >= 300) {
          return {
            ok: false,
            error: 'HTTP ' + status + (res.statusText() ? ' ' + res.statusText() : ''),
            httpStatus: status
          }
        }
        const buf = await res.body()
        if (buf.length > cap) {
          return { ok: false, error: '超过单次取字节上限 ' + Math.round(cap / 1048576) + 'MB' }
        }
        const headers = res.headers()
        const mime = String(headers['content-type'] || '').split(';')[0].trim()
        return {
          ok: true,
          base64: buf.toString('base64'),
          mime,
          bytes: buf.length,
          via: 'background'
        }
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) }
      }
    })
  }

  async _sendResult(baseUrl, taskId, payload) {
    try {
      await postJson(baseUrl + '/ui-blocks/agent/result', {
        instance: INSTANCE_NAME,
        taskId,
        ...payload
      })
    } catch {}
  }

  async _runTask(baseUrl, task, aliveRows) {
    const taskId = task && task.id
    const tabId = task && task.tabId
    if (typeof tabId !== 'number') {
      return this._sendResult(baseUrl, taskId, { ok: false, error: '任务缺 tabId' })
    }
    const target = aliveRows.find((r) => r.tabId === tabId)
    if (!target || !target._item || !target._item.page || target._item.page.isClosed()) {
      return this._sendResult(baseUrl, taskId, { ok: false, error: '目标标签页已关闭或已休眠（未在前台且会话未活跃）' })
    }
    if (!target.capturable) {
      return this._sendResult(baseUrl, taskId, { ok: false, error: '该页抓不了：' + (target.reason || '不支持') })
    }

    const page = target._item.page
    let out
    try {
      const extractorSource = await this._loadExtractorSource()
      await this._ensureFetchBridge(page)

      const hasExtractor = await page.evaluate(() => Boolean(globalThis.dshPageCapture && typeof globalThis.dshPageCapture.extract === 'function'))
      if (!hasExtractor) {
        await page.evaluate(extractorSource)
      }

      const opts = { origin: target.url, title: target.title }
      if (task.includes) opts.includes = String(task.includes)
      if (task.maxBytes) opts.maxBytes = Number(task.maxBytes)

      out = await page.evaluate(async (o) => {
        const hadChrome = typeof globalThis.chrome !== 'undefined'
        const prevChrome = globalThis.chrome
        const hadRuntime = hadChrome && prevChrome && typeof prevChrome.runtime !== 'undefined'
        const prevRuntime = hadRuntime ? prevChrome.runtime : undefined
        const prevSend = hadRuntime && prevRuntime ? prevRuntime.sendMessage : undefined

        const shimSendMessage = (msg, cb) => {
          if (msg && msg.type === 'dsh-capture-fetch' && typeof window.__dshAiBrowserCaptureFetch === 'function') {
            window.__dshAiBrowserCaptureFetch(msg.url, msg.maxBytes || 0).then(
              (res) => { if (typeof cb === 'function') cb(res) },
              (err) => { if (typeof cb === 'function') cb({ ok: false, error: String((err && err.message) || err) }) }
            )
            return
          }
          if (typeof prevSend === 'function') return prevSend.call(prevRuntime, msg, cb)
          if (typeof cb === 'function') cb({ ok: false, error: 'unsupported runtime message' })
        }

        if (!hadChrome || !prevChrome) {
          globalThis.chrome = { runtime: { sendMessage: shimSendMessage, lastError: null } }
        } else if (!hadRuntime || !prevRuntime) {
          prevChrome.runtime = { sendMessage: shimSendMessage, lastError: null }
        } else {
          prevRuntime.sendMessage = shimSendMessage
        }

        try {
          const result = await globalThis.dshPageCapture.extract(document, o)
          if (result && result.report && document.visibilityState === 'hidden') {
            result.report.hiddenTab = true
          }
          return result
        } finally {
          if (!hadChrome) {
            try { delete globalThis.chrome } catch { globalThis.chrome = undefined }
          } else if (!hadRuntime) {
            try { delete prevChrome.runtime } catch { prevChrome.runtime = undefined }
          } else {
            prevRuntime.sendMessage = prevSend
          }
        }
      }, opts)

      if (!out || !out.files) {
        throw new Error('抽取函数没有返回 files')
      }
    } catch (e) {
      return this._sendResult(baseUrl, taskId, { ok: false, error: '抓取失败：' + String((e && e.message) || e) })
    }

    // Reference viewport screenshot (best-effort, non-fatal, same shape as extension-capture)
    if (out.report && out.report.screenshot) {
      try {
        const pngBuf = await page.screenshot({ type: 'png', fullPage: false })
        const shotPath = out.report.screenshot.path || 'reference/viewport.png'
        const b64 = pngBuf.toString('base64')
        const bytes = pngBuf.length
        out.files.push({ path: shotPath, content: b64, base64: true, bytes })
        out.report.screenshot.bytes = bytes
        out.report.screenshot.mime = 'image/png'
        if (Array.isArray(out.report.files)) out.report.files.push({ path: shotPath, bytes })
        out.report.bytes = Number(out.report.bytes || 0) + bytes
      } catch (e) {
        out.report.screenshot.error = String((e && e.message) || e)
      }
    }

    return this._sendResult(baseUrl, taskId, { ok: true, files: out.files, report: out.report })
  }

  async _tick() {
    if (this.disposed) return
    if (this.busy) {
      this._schedule(POLL_MS)
      return
    }
    if (Date.now() < this.backoffUntil) {
      this._schedule(POLL_MS)
      return
    }
    const port = Number(this.getPort && this.getPort())
    if (!Number.isFinite(port) || port <= 0) {
      this._schedule(POLL_MS)
      return
    }

    this.busy = true
    try {
      const aliveRows = await this._collectAliveTabs()
      if (aliveRows.length === 0 && !this.hadReportedTabs) {
        return
      }

      const tabs = aliveRows.map(({ _item, ...rest }) => rest)
      const tag = tabsTag(tabs)
      const needFull = !this.lastFull || this.lastFull.tag !== tag || (Date.now() - this.lastFull.at >= TABS_FULL_MS)
      const body = needFull
        ? { instance: INSTANCE_NAME, tabs, tabsTag: tag }
        : { instance: INSTANCE_NAME, tabsTag: tag }

      const baseUrl = `http://127.0.0.1:${port}`
      const res = await postJson(baseUrl + '/ui-blocks/agent/poll', body)
      if (res.status === 404) {
        // dsh-ui-block is not installed or agent hub disabled; back off quietly
        this.backoffUntil = Date.now() + DISABLED_RETRY_MS
        this.hadReportedTabs = false
        this.lastFull = null
        return
      }
      if (res.status === 200 && res.json && typeof res.json === 'object') {
        if (needFull) this.lastFull = { tag, at: Date.now() }
        this.lastPollAt = Date.now()
        this.lastReportedCount = tabs.length
        this.lastError = ''
        this.hadReportedTabs = tabs.length > 0
        if (res.json.task) {
          this.lastTaskId = res.json.task.id || null
          await this._runTask(baseUrl, res.json.task, aliveRows)
        }
      }
    } catch (err) {
      this.lastError = String((err && err.message) || err)
      this.backoffUntil = Date.now() + 5000
    } finally {
      this.busy = false
      this._schedule(POLL_MS)
    }
  }
}
