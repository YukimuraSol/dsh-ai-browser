/**
 * ExternalRelayHub — manages Chrome MV3 extension-relay WebSocket connections.
 *
 * Responsibilities:
 *  - Track connected real Chrome browser instances (by instanceId)
 *  - Maintain each external tab's real-time visibility (VISIBLE | BG_TAB | MINIMIZED | CLOSED)
 *  - Route RPC commands (snapshot / act / screenshot / input / pick / navigate / activate_tab / detach)
 *  - Control on-demand screencast watch state (watch true/false)
 *  - Heartbeat / dead-socket cleanup
 */

import { execFile } from 'node:child_process'

const DEFAULT_RPC_TIMEOUT_MS = 30000
const DEFAULT_HEARTBEAT_MS = 15000
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 45000

export function makeExternalPageId(instanceId, tabId) {
  return `ext:${String(instanceId)}:${Number(tabId)}`
}

export function isExternalPageId(pageId) {
  return typeof pageId === 'string' && pageId.startsWith('ext:')
}

export function parseExternalPageId(pageId) {
  if (!isExternalPageId(pageId)) return null
  const firstColon = pageId.indexOf(':')
  const lastColon = pageId.lastIndexOf(':')
  if (firstColon < 0 || lastColon <= firstColon) return null
  const instanceId = pageId.slice(firstColon + 1, lastColon)
  const tabId = Number(pageId.slice(lastColon + 1))
  if (!instanceId || !Number.isInteger(tabId) || tabId < 0) return null
  return { instanceId, tabId }
}

let _procCacheAt = 0
let _procFallbackName = null
let _procRefreshInFlight = false

function refreshHostBrowserFallback() {
  if (_procRefreshInFlight) return
  if (_procCacheAt > 0 && Date.now() - _procCacheAt < 5000) return
  _procRefreshInFlight = true
  _procCacheAt = Date.now()
  if (process.platform === 'win32') {
    const cmd = 'Get-Process -ErrorAction SilentlyContinue | ForEach-Object { $_.ProcessName.ToLower() } | Sort-Object -Unique'
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true, timeout: 3000 }, (err, stdout) => {
      _procRefreshInFlight = false
      if (err) return
      const set = new Set(String(stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean))
      if (set.has('chrome')) {
        _procFallbackName = null
        return
      }
      const candidates = [
        ['quark', 'Quark'],
        ['msedge', 'Edge'],
        ['brave', 'Brave'],
        ['opera', 'Opera'],
        ['vivaldi', 'Vivaldi'],
        ['arc', 'Arc']
      ]
      const hits = candidates.filter(([proc]) => set.has(proc))
      _procFallbackName = hits.length === 1 ? hits[0][1] : (set.has('quark') ? 'Quark' : null)
    })
  } else {
    _procRefreshInFlight = false
  }
}

function refineBrowserName(rawName) {
  const name = String(rawName || 'Chrome').trim() || 'Chrome'
  if (name.toLowerCase() !== 'chrome') return name
  refreshHostBrowserFallback()
  return _procFallbackName || name
}

function normalizeVisibility(raw) {
  const v = String(raw || '').toUpperCase()
  if (v === 'VISIBLE' || v === 'BG_TAB' || v === 'MINIMIZED' || v === 'RESTRICTED' || v === 'CLOSED') return v
  return 'BG_TAB'
}

export class ExternalRelayHub {
  constructor(options = {}) {
    this.rpcTimeoutMs = Number(options.rpcTimeoutMs) > 0 ? Number(options.rpcTimeoutMs) : DEFAULT_RPC_TIMEOUT_MS
    this.heartbeatMs = Number(options.heartbeatMs) > 0 ? Number(options.heartbeatMs) : DEFAULT_HEARTBEAT_MS
    this.heartbeatTimeoutMs = Number(options.heartbeatTimeoutMs) > 0 ? Number(options.heartbeatTimeoutMs) : DEFAULT_HEARTBEAT_TIMEOUT_MS

    /** @type {Map<string, any>} instanceId -> conn */
    this.instances = new Map()
    /** @type {Map<string, any>} rpcId -> { resolve, reject, timer, instanceId } */
    this.pendingRpcs = new Map()
    this._nextRpcSeq = 1
    this._listeners = {
      instanceConnected: [],
      instanceDisconnected: [],
      tabsChanged: [],
      tabVisibility: [],
      tabUrlChanged: [],
      tabClosed: [],
      frame: [],
      aiCursor: []
    }
    this._hbTimer = null
  }

  on(event, fn) {
    if (this._listeners[event] && typeof fn === 'function') {
      this._listeners[event].push(fn)
    }
    return () => {
      const arr = this._listeners[event]
      if (!arr) return
      const i = arr.indexOf(fn)
      if (i >= 0) arr.splice(i, 1)
    }
  }

  _emit(event, ...args) {
    const arr = this._listeners[event]
    if (!arr) return
    for (const fn of arr) {
      try { fn(...args) } catch {}
    }
  }

  startHeartbeat() {
    if (this._hbTimer) return
    this._hbTimer = setInterval(() => {
      const now = Date.now()
      for (const conn of Array.from(this.instances.values())) {
        if (now - conn.lastSeenAt > this.heartbeatTimeoutMs) {
          try { conn.ws.close(4001, 'heartbeat timeout') } catch {}
          this._handleDisconnect(conn.instanceId, conn)
          continue
        }
        this._send(conn, { type: 'ping', ts: now })
      }
    }, this.heartbeatMs)
    if (this._hbTimer && typeof this._hbTimer.unref === 'function') {
      this._hbTimer.unref()
    }
  }

  _send(conn, payload) {
    if (!conn || !conn.ws || conn.ws.readyState !== 1) return false
    try {
      conn.ws.send(JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  /**
   * Attach a newly upgraded WebSocket from extension-relay.
   */
  handleConnection(ws, { instanceId: hintInstanceId = '', dshPort = 0 } = {}) {
    this.startHeartbeat()
    let boundId = String(hintInstanceId || '').trim()
    let conn = null

    const ensureConn = (id, meta = {}) => {
      const finalId = String(id || boundId || `chrome-${Date.now().toString(36)}`).trim()
      if (conn && conn.instanceId === finalId) {
        conn.lastSeenAt = Date.now()
        if (meta.browserName) conn.browserName = String(meta.browserName)
        if (meta.version) conn.version = String(meta.version)
        return conn
      }
      // If another socket existed for the same instanceId, replace cleanly
      const prev = this.instances.get(finalId)
      if (prev && prev.ws !== ws) {
        try { prev.ws.close(4000, 'replaced') } catch {}
        this._rejectInstanceRpcs(finalId, 'Extension reconnected')
      }
      boundId = finalId
      conn = {
        instanceId: finalId,
        browserName: String(meta.browserName || 'Chrome'),
        version: String(meta.version || ''),
        ws,
        connectedAt: Date.now(),
        lastSeenAt: Date.now(),
        tabs: new Map(), // tabId -> tabInfo
        watchedTabs: new Set()
      }
      this.instances.set(finalId, conn)
      this._send(conn, { type: 'welcome', instanceId: finalId, dshPort: Number(dshPort) || 0 })
      this._emit('instanceConnected', finalId, conn)
      return conn
    }

    if (boundId) {
      ensureConn(boundId)
    }

    ws.on('message', (raw) => {
      let msg
      try { msg = JSON.parse(String(raw)) } catch { return }
      if (!msg || typeof msg !== 'object') return

      const msgInstId = String(msg.instanceId || boundId || '').trim()
      if (msg.type === 'hello') {
        const c = ensureConn(msgInstId, msg)
        if (Array.isArray(msg.tabs)) {
          this._applyTabsList(c, msg.tabs, Date.now())
        }
        return
      }

      if (!conn && msgInstId) {
        ensureConn(msgInstId)
      }
      if (!conn) return
      conn.lastSeenAt = Date.now()

      if (msg.type === 'pong' || msg.type === 'ping') {
        if (msg.type === 'ping') this._send(conn, { type: 'pong', ts: Date.now() })
        return
      }

      if (msg.type === 'tabs_sync') {
        if (Array.isArray(msg.tabs)) {
          this._applyTabsList(conn, msg.tabs, Number(msg.timestamp) || Date.now())
        }
        return
      }

      if (msg.type === 'tab_closed') {
        const tabId = Number(msg.tabId)
        if (!Number.isInteger(tabId)) return
        const ts = Number(msg.timestamp) || Date.now()
        const pageId = makeExternalPageId(conn.instanceId, tabId)
        const prev = conn.tabs.get(tabId)
        conn.tabs.delete(tabId)
        conn.watchedTabs.delete(tabId)
        this._emit('tabClosed', pageId, {
          instanceId: conn.instanceId,
          tabId,
          pageId,
          url: (prev && prev.url) || String(msg.url || ''),
          title: (prev && prev.title) || String(msg.title || ''),
          timestamp: ts
        })
        this._emit('tabsChanged', conn.instanceId)
        return
      }

      if (msg.type === 'tab_visibility' || msg.type === 'tab_updated') {
        const tabId = Number(msg.tabId)
        if (!Number.isInteger(tabId)) return
        const ts = Number(msg.timestamp) || Date.now()
        const prev = conn.tabs.get(tabId)
        const vis = msg.visibility !== undefined
          ? normalizeVisibility(msg.visibility)
          : (prev ? prev.visibility : 'BG_TAB')
        const pageId = makeExternalPageId(conn.instanceId, tabId)

        if (vis === 'CLOSED') {
          conn.tabs.delete(tabId)
          conn.watchedTabs.delete(tabId)
          this._emit('tabClosed', pageId, {
            instanceId: conn.instanceId,
            tabId,
            pageId,
            url: (prev && prev.url) || String(msg.url || ''),
            title: (prev && prev.title) || String(msg.title || ''),
            timestamp: ts
          })
          this._emit('tabsChanged', conn.instanceId)
          return
        }

        const next = {
          tabId,
          pageId,
          instanceId: conn.instanceId,
          url: msg.url !== undefined ? String(msg.url || '') : (prev ? prev.url : ''),
          title: msg.title !== undefined ? String(msg.title || '') : (prev ? prev.title : ''),
          visibility: vis,
          width: Number(msg.width) > 0 ? Number(msg.width) : (prev ? prev.width : 1280),
          height: Number(msg.height) > 0 ? Number(msg.height) : (prev ? prev.height : 800),
          windowId: msg.windowId !== undefined ? msg.windowId : (prev ? prev.windowId : null),
          attached: msg.attached !== undefined ? !!msg.attached : (prev ? prev.attached : false),
          muted: msg.muted !== undefined ? !!msg.muted : (prev ? prev.muted : undefined),
          updatedAt: ts
        }
        conn.tabs.set(tabId, next)

        if (!prev || prev.visibility !== next.visibility) {
          this._emit('tabVisibility', pageId, {
            instanceId: conn.instanceId,
            tabId,
            pageId,
            prevVisibility: prev ? prev.visibility : null,
            visibility: next.visibility,
            url: next.url,
            title: next.title,
            width: next.width,
            height: next.height,
            timestamp: ts
          })
        }
        if (prev && next.url && prev.url !== next.url) {
          this._emit('tabUrlChanged', pageId, {
            instanceId: conn.instanceId,
            tabId,
            pageId,
            fromUrl: prev.url,
            toUrl: next.url,
            title: next.title,
            visibility: next.visibility,
            timestamp: ts
          })
        }
        this._emit('tabsChanged', conn.instanceId)
        return
      }

      if (msg.type === 'frame') {
        const tabId = Number(msg.tabId)
        if (!Number.isInteger(tabId) || !msg.data) return
        const pageId = makeExternalPageId(conn.instanceId, tabId)
        const tab = conn.tabs.get(tabId)
        const meta = {
          width: (msg.meta && Number(msg.meta.width)) || (tab && tab.width) || 1280,
          height: (msg.meta && Number(msg.meta.height)) || (tab && tab.height) || 800,
          timestamp: (msg.meta && Number(msg.meta.timestamp)) || Date.now() / 1000
        }
        if (tab && meta.width > 0 && meta.height > 0) {
          tab.width = meta.width
          tab.height = meta.height
        }
        this._emit('frame', pageId, {
          instanceId: conn.instanceId,
          tabId,
          pageId,
          data: String(msg.data),
          meta
        })
        return
      }

      if (msg.type === 'ai-cursor') {
        const tabId = Number(msg.tabId)
        if (!Number.isInteger(tabId)) return
        const x = Number(msg.x)
        const y = Number(msg.y)
        if (!Number.isFinite(x) || !Number.isFinite(y)) return
        const pageId = makeExternalPageId(conn.instanceId, tabId)
        this._emit('aiCursor', pageId, {
          instanceId: conn.instanceId,
          tabId,
          pageId,
          x,
          y,
          action: String(msg.action || ''),
          label: String(msg.label || ''),
          ripple: !!msg.ripple
        })
        return
      }

      if (msg.type === 'rpc_result' && msg.id) {
        const pending = this.pendingRpcs.get(String(msg.id))
        if (!pending) return
        this.pendingRpcs.delete(String(msg.id))
        clearTimeout(pending.timer)
        if (msg.ok) {
          pending.resolve(msg.result)
        } else {
          const err = new Error(String(msg.error || 'External browser RPC failed'))
          if (msg.errorCode) err.code = String(msg.errorCode)
          pending.reject(err)
        }
      }
    })

    ws.on('close', () => {
      if (conn) this._handleDisconnect(conn.instanceId, conn)
    })

    ws.on('error', () => {
      if (conn) this._handleDisconnect(conn.instanceId, conn)
    })
  }

  _applyTabsList(conn, rawTabs, timestamp) {
    const nextIds = new Set()
    for (const item of rawTabs) {
      if (!item || typeof item !== 'object') continue
      const tabId = Number(item.tabId)
      if (!Number.isInteger(tabId)) continue
      nextIds.add(tabId)
      const pageId = makeExternalPageId(conn.instanceId, tabId)
      const prev = conn.tabs.get(tabId)
      const vis = normalizeVisibility(item.visibility)
      const next = {
        tabId,
        pageId,
        instanceId: conn.instanceId,
        url: String(item.url || ''),
        title: String(item.title || ''),
        visibility: vis,
        width: Number(item.width) > 0 ? Number(item.width) : (prev ? prev.width : 1280),
        height: Number(item.height) > 0 ? Number(item.height) : (prev ? prev.height : 800),
        windowId: item.windowId !== undefined ? item.windowId : (prev ? prev.windowId : null),
        attached: item.attached !== undefined ? !!item.attached : (prev ? prev.attached : false),
        muted: item.muted !== undefined ? !!item.muted : (prev ? prev.muted : undefined),
        updatedAt: timestamp
      }
      conn.tabs.set(tabId, next)

      if (prev && prev.visibility !== next.visibility) {
        this._emit('tabVisibility', pageId, {
          instanceId: conn.instanceId,
          tabId,
          pageId,
          prevVisibility: prev.visibility,
          visibility: next.visibility,
          url: next.url,
          title: next.title,
          width: next.width,
          height: next.height,
          timestamp
        })
      }
      if (prev && next.url && prev.url !== next.url) {
        this._emit('tabUrlChanged', pageId, {
          instanceId: conn.instanceId,
          tabId,
          pageId,
          fromUrl: prev.url,
          toUrl: next.url,
          title: next.title,
          visibility: next.visibility,
          timestamp
        })
      }
    }

    // Any previously known tab missing from the full sync is CLOSED
    for (const [oldTabId, oldTab] of Array.from(conn.tabs.entries())) {
      if (!nextIds.has(oldTabId)) {
        conn.tabs.delete(oldTabId)
        conn.watchedTabs.delete(oldTabId)
        this._emit('tabClosed', oldTab.pageId, {
          instanceId: conn.instanceId,
          tabId: oldTabId,
          pageId: oldTab.pageId,
          url: oldTab.url,
          title: oldTab.title,
          timestamp
        })
      }
    }

    this._emit('tabsChanged', conn.instanceId)
  }

  _rejectInstanceRpcs(instanceId, reason) {
    for (const [id, pending] of Array.from(this.pendingRpcs.entries())) {
      if (pending.instanceId === instanceId) {
        this.pendingRpcs.delete(id)
        clearTimeout(pending.timer)
        const err = new Error(reason)
        err.code = 'EXTENSION_DISCONNECTED'
        pending.reject(err)
      }
    }
  }

  _handleDisconnect(instanceId, conn) {
    const cur = this.instances.get(instanceId)
    if (cur !== conn) return
    this.instances.delete(instanceId)
    this._rejectInstanceRpcs(instanceId, 'External browser extension disconnected')
    this._emit('instanceDisconnected', instanceId, conn)
  }

  getTab(pageId) {
    const parsed = parseExternalPageId(pageId)
    if (!parsed) return null
    const conn = this.instances.get(parsed.instanceId)
    if (!conn) return null
    return conn.tabs.get(parsed.tabId) || null
  }

  isInstanceConnected(instanceId) {
    const conn = this.instances.get(instanceId)
    return !!(conn && conn.ws && conn.ws.readyState === 1)
  }

  listExternalBrowsers(lockLookup = null) {
    const out = []
    for (const conn of this.instances.values()) {
      const tabs = []
      for (const tab of conn.tabs.values()) {
        const lockedBy = typeof lockLookup === 'function' ? (lockLookup(tab.pageId) || null) : null
        tabs.push({
          pageId: tab.pageId,
          tabId: tab.tabId,
          instanceId: conn.instanceId,
          source: 'external',
          visibility: tab.visibility,
          available: tab.visibility === 'VISIBLE',
          url: tab.url,
          title: tab.title,
          width: tab.width,
          height: tab.height,
          attached: !!tab.attached,
          lockedBySessionId: lockedBy
        })
      }
      out.push({
        instanceId: conn.instanceId,
        browserName: refineBrowserName(conn.browserName),
        version: conn.version,
        connected: true,
        connectedAt: conn.connectedAt,
        tabCount: tabs.length,
        tabs
      })
    }
    return out
  }

  setWatch(pageId, active, opts = {}) {
    const parsed = parseExternalPageId(pageId)
    if (!parsed) return false
    const conn = this.instances.get(parsed.instanceId)
    if (!conn) return false
    if (active) conn.watchedTabs.add(parsed.tabId)
    else conn.watchedTabs.delete(parsed.tabId)
    return this._send(conn, {
      type: 'watch',
      tabId: parsed.tabId,
      active: !!active,
      quality: opts.quality || 82,
      maxWidth: opts.maxWidth || 1920,
      maxHeight: opts.maxHeight || 1200
    })
  }

  async createExternalTab(instanceId, url, { active = true, timeoutMs = null } = {}) {
    const instId = String(instanceId || '').trim()
    const conn = this.instances.get(instId)
    if (!conn || !conn.ws || conn.ws.readyState !== 1) {
      const err = new Error(`External browser "${instId}" is not connected`)
      err.code = 'EXTENSION_DISCONNECTED'
      throw err
    }
    const id = `rpc_${this._nextRpcSeq++}`
    const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : this.rpcTimeoutMs
    const res = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id)
        const err = new Error(`External browser RPC "create_tab" timed out after ${ms}ms`)
        err.code = 'RPC_TIMEOUT'
        reject(err)
      }, ms)
      this.pendingRpcs.set(id, { resolve, reject, timer, instanceId: instId })
      const sent = this._send(conn, {
        type: 'rpc',
        id,
        method: 'create_tab',
        params: { url: String(url || ''), active: active !== false }
      })
      if (!sent) {
        clearTimeout(timer)
        this.pendingRpcs.delete(id)
        const err = new Error('Failed to send RPC to external browser extension')
        err.code = 'EXTENSION_DISCONNECTED'
        reject(err)
      }
    })
    const tabId = Number(res && res.tabId)
    if (!Number.isInteger(tabId)) {
      throw new Error('create_tab did not return a valid tabId')
    }
    const pageId = makeExternalPageId(instId, tabId)
    const tab = {
      pageId,
      tabId,
      windowId: res.windowId,
      instanceId: instId,
      url: String((res && res.url) || url || ''),
      title: String((res && res.title) || ''),
      visibility: normalizeVisibility(res && res.visibility ? res.visibility : 'VISIBLE'),
      width: 1280,
      height: 800,
      attached: false,
      muted: undefined
    }
    conn.tabs.set(tabId, tab)
    return { ok: true, ...tab }
  }

  rpc(pageId, method, params = {}, timeoutMs = null) {
    const parsed = parseExternalPageId(pageId)
    if (!parsed) {
      const err = new Error(`Invalid external pageId: ${pageId}`)
      err.code = 'INVALID_EXTERNAL_PAGE'
      return Promise.reject(err)
    }
    const conn = this.instances.get(parsed.instanceId)
    if (!conn || !conn.ws || conn.ws.readyState !== 1) {
      const err = new Error('External browser extension is not connected')
      err.code = 'EXTENSION_DISCONNECTED'
      return Promise.reject(err)
    }
    const id = `rpc_${this._nextRpcSeq++}`
    const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : this.rpcTimeoutMs
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id)
        const err = new Error(`External browser RPC "${method}" timed out after ${ms}ms`)
        err.code = 'RPC_TIMEOUT'
        reject(err)
      }, ms)
      this.pendingRpcs.set(id, { resolve, reject, timer, instanceId: parsed.instanceId })
      const sent = this._send(conn, {
        type: 'rpc',
        id,
        method,
        params: { ...params, tabId: parsed.tabId }
      })
      if (!sent) {
        clearTimeout(timer)
        this.pendingRpcs.delete(id)
        const err = new Error('Failed to send RPC to external browser extension')
        err.code = 'EXTENSION_DISCONNECTED'
        reject(err)
      }
    })
  }

  dispose() {
    if (this._hbTimer) {
      clearInterval(this._hbTimer)
      this._hbTimer = null
    }
    for (const [id, pending] of Array.from(this.pendingRpcs.entries())) {
      clearTimeout(pending.timer)
      const err = new Error('ExternalRelayHub disposed')
      err.code = 'HUB_DISPOSED'
      pending.reject(err)
      this.pendingRpcs.delete(id)
    }
    for (const conn of Array.from(this.instances.values())) {
      try { conn.ws.close(1001, 'hub disposed') } catch {}
    }
    this.instances.clear()
  }
}
