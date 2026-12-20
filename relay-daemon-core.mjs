/**
 * RelayDaemonCore — transport-agnostic routing core for the standalone local
 * Relay Hub Daemon (fixed loopback port).
 *
 * Responsibilities:
 *  - DSH instance registry (online list + default instance)
 *  - Per-window ownership of real Chrome tabs, with drag inheritance + offline fallback
 *  - Cross-instance single-write lock (a tab routes only to its owner DSH)
 *  - RPC id rewriting + result routing between DSH instances and the real Chrome extension
 *
 * It is deliberately transport-agnostic: sockets are EventEmitter-based objects
 * with .send(string), .close(code, reason), .readyState, so the same core drives
 * the real zero-dependency WebSocket server and the in-memory test sockets.
 */

import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'

export const RELAY_PROTOCOL_VERSION = 1
export const RELAY_PORT = 17380
export const RELAY_HOST = '127.0.0.1'
export const RELAY_DIR = path.join(os.homedir(), '.dsh-ai-browser-relay')
export const RELAY_TOKEN_FILE = path.join(RELAY_DIR, 'token.json')
export const RELAY_PID_FILE = path.join(RELAY_DIR, 'daemon.pid')

export function relayHealthUrl() { return `http://${RELAY_HOST}:${RELAY_PORT}/health` }
export function relayWsUrl(role, params = {}) {
  const q = new URLSearchParams({ role, ...params })
  return `ws://${RELAY_HOST}:${RELAY_PORT}/relay?${q.toString()}`
}

/** Create (once) or read the per-user relay token used for DSH<->daemon handshake. */
export function ensureRelayToken() {
  try {
    fs.mkdirSync(RELAY_DIR, { recursive: true })
    if (fs.existsSync(RELAY_TOKEN_FILE)) {
      const j = JSON.parse(fs.readFileSync(RELAY_TOKEN_FILE, 'utf8'))
      if (j && typeof j.token === 'string' && j.token.length >= 16) return j.token
    }
  } catch {}
  const token = crypto.randomBytes(32).toString('hex')
  try {
    fs.writeFileSync(RELAY_TOKEN_FILE, JSON.stringify({ token, createdAt: Date.now() }), { mode: 0o600 })
  } catch {}
  return token
}
export function readRelayToken() {
  try {
    const j = JSON.parse(fs.readFileSync(RELAY_TOKEN_FILE, 'utf8'))
    return (j && typeof j.token === 'string') ? j.token : null
  } catch { return null }
}

function tabKey(chromeId, tabId) { return `${chromeId}:${Number(tabId)}` }
function winKey(chromeId, windowId) { return `${chromeId}:${windowId}` }

function normalizeVisibility(v) {
  const s = String(v || '').toUpperCase()
  return (s === 'VISIBLE' || s === 'BG_TAB' || s === 'MINIMIZED' || s === 'RESTRICTED' || s === 'CLOSED') ? s : 'BG_TAB'
}

export class RelayDaemonCore {
  constructor(options = {}) {
    this.protocol = Number(options.protocol) > 0 ? Number(options.protocol) : RELAY_PROTOCOL_VERSION
    this.heartbeatMs = Number(options.heartbeatMs) > 0 ? Number(options.heartbeatMs) : 15000
    this.heartbeatTimeoutMs = Number(options.heartbeatTimeoutMs) > 0 ? Number(options.heartbeatTimeoutMs) : 45000
    this.rpcTimeoutMs = Number(options.rpcTimeoutMs) > 0 ? Number(options.rpcTimeoutMs) : 30000
    /** dshInstanceId -> { ws, displayName, protocol, connectedAt, lastSeenAt } */
    this.dsh = new Map()
    /** chromeId -> { ws, browserName, version, lastSeenAt, tabs: Map<tabId, tab> } */
    this.chrome = new Map()
    /** winKey -> dshInstanceId (explicit per-window assignment) */
    this.windowOwner = new Map()
    /** tabKey -> dshInstanceId (effective owner after fallback resolution) */
    this.tabOwner = new Map()
    /** globalRpcId -> { dshId, originalId, chromeId, tabId, timer } */
    this.rpcRoutes = new Map()
    this._nextRpcSeq = 1
    this._hbTimer = null
    this._listeners = { dshChanged: [], chromeDisconnected: [] }
  }

  on(event, fn) {
    if (this._listeners[event] && typeof fn === 'function') this._listeners[event].push(fn)
    return () => {
      const a = this._listeners[event]; if (!a) return
      const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1)
    }
  }
  _emit(event, ...args) {
    const a = this._listeners[event]; if (!a) return
    for (const fn of a) { try { fn(...args) } catch {} }
  }

  // ---- registry --------------------------------------------------------
  defaultDshId() {
    for (const id of this.dsh.keys()) return id
    return null
  }
  listDshInstances() {
    const def = this.defaultDshId()
    return Array.from(this.dsh.values()).map((c) => ({
      dshInstanceId: c.dshInstanceId,
      displayName: c.displayName,
      protocol: c.protocol,
      isDefault: c.dshInstanceId === def
    }))
  }
  _broadcastDshInstances() {
    const payload = { type: 'dsh_instances', instances: this.listDshInstances(), defaultDshInstanceId: this.defaultDshId() }
    for (const conn of this.chrome.values()) this._send(conn, payload)
  }

  // ---- ownership -------------------------------------------------------
  ownerOfWindow(chromeId, windowId) {
    const explicit = this.windowOwner.get(winKey(chromeId, windowId))
    if (explicit && this.dsh.has(explicit)) return explicit
    return this.defaultDshId()
  }
  ownerOfTab(chromeId, tabId) {
    const conn = this.chrome.get(chromeId)
    const tab = conn && conn.tabs.get(Number(tabId))
    if (!tab) return this.tabOwner.get(tabKey(chromeId, tabId)) || null
    return this.ownerOfWindow(chromeId, tab.windowId)
  }

  // ---- socket helpers --------------------------------------------------
  _send(conn, payload) {
    if (!conn || !conn.ws || conn.ws.readyState !== 1) return false
    try { conn.ws.send(JSON.stringify(payload)); return true } catch { return false }
  }
  _sendDsh(dshId, chromeId, payload) {
    const d = this.dsh.get(dshId)
    if (!d) return false
    return this._send(d, { ...payload, chromeId })
  }

  // ---- DSH client lifecycle -------------------------------------------
  attachDsh(ws, { dshInstanceId, displayName = '', protocol = 1 } = {}) {
    const id = String(dshInstanceId || '').trim()
    if (!id) { try { ws.close(4003, 'missing dshInstanceId') } catch {}; return null }
    this.startHeartbeat()
    const prev = this.dsh.get(id)
    if (prev && prev.ws !== ws) { try { prev.ws.close(4000, 'replaced') } catch {} }
    const conn = { ws, dshInstanceId: id, displayName: String(displayName || id), protocol: Number(protocol) || 1, connectedAt: Date.now(), lastSeenAt: Date.now() }
    this.dsh.set(id, conn)
    this._send(conn, { type: 'dsh_welcome', dshInstanceId: id, protocol: this.protocol })
    this._recomputeAllOwnership()
    this._broadcastDshInstances()
    this._emit('dshChanged')

    ws.on('message', (raw) => {
      let msg; try { msg = JSON.parse(String(raw)) } catch { return }
      if (!msg || typeof msg !== 'object') return
      conn.lastSeenAt = Date.now()
      this._handleDshMessage(conn, msg)
    })
    const onGone = () => {
      const cur = this.dsh.get(id)
      if (cur !== conn) return
      this.dsh.delete(id)
      this._recomputeAllOwnership()
      this._broadcastDshInstances()
      this._emit('dshChanged')
    }
    ws.on('close', onGone)
    ws.on('error', onGone)
    return conn
  }

  _handleDshMessage(conn, msg) {
    if (msg.type === 'pong' || msg.type === 'ping') {
      if (msg.type === 'ping') this._send(conn, { type: 'pong', ts: Date.now() })
      return
    }
    const chromeId = String(msg.chromeId || '')
    if (msg.type === 'rpc') {
      const isInstanceRpc = msg.method === 'create_tab'
      const rawTabId = msg.params && msg.params.tabId
      const tabId = (rawTabId === undefined || rawTabId === null || rawTabId === '') ? null : Number(rawTabId)
      if (!isInstanceRpc) {
        // Cross-instance single-write lock: only the effective owner may drive a tab.
        const owner = this.ownerOfTab(chromeId, tabId)
        if (owner !== conn.dshInstanceId) {
          this._send(conn, { type: 'rpc_result', chromeId, id: msg.id, ok: false, errorCode: 'EXTERNAL_TAB_LOCKED', error: `Tab ${chromeId}:${tabId} is owned by ${owner || 'no online DSH instance'}` })
          return
        }
      }
      const chromeConn = this.chrome.get(chromeId)
      if (!chromeConn || chromeConn.ws.readyState !== 1) {
        this._send(conn, { type: 'rpc_result', chromeId, id: msg.id, ok: false, errorCode: 'EXTENSION_DISCONNECTED', error: 'External browser extension is not connected' })
        return
      }
      const globalId = `grpc_${this._nextRpcSeq++}`
      const effectiveTimeoutMs = msg.method === 'uiBlockCapture' ? Math.max(this.rpcTimeoutMs, 120000) : this.rpcTimeoutMs
      const timer = setTimeout(() => {
        this.rpcRoutes.delete(globalId)
        this._send(conn, { type: 'rpc_result', chromeId, id: msg.id, ok: false, errorCode: 'RPC_TIMEOUT', error: `RPC ${msg.method} timed out` })
      }, effectiveTimeoutMs)
      if (timer && typeof timer.unref === 'function') timer.unref()
      this.rpcRoutes.set(globalId, { dshId: conn.dshInstanceId, originalId: msg.id, chromeId, tabId, method: msg.method, timer })
      this._send(chromeConn, { type: 'rpc', id: globalId, method: msg.method, params: msg.params || {} })
      return
    }
    if (msg.type === 'watch') {
      const chromeConn = this.chrome.get(chromeId)
      if (!chromeConn) return
      const { chromeId: _drop, ...rest } = msg
      this._send(chromeConn, rest)
      return
    }
  }

  // ---- Chrome (extension) lifecycle -----------------------------------
  attachChrome(ws, { instanceId } = {}) {
    const id = String(instanceId || '').trim() || `chrome-${Date.now().toString(36)}`
    this.startHeartbeat()
    const prev = this.chrome.get(id)
    if (prev && prev.ws !== ws) { try { prev.ws.close(4000, 'replaced') } catch {} }
    const conn = { ws, instanceId: id, browserName: 'Chrome', version: '', lastSeenAt: Date.now(), tabs: new Map() }
    this.chrome.set(id, conn)
    this._send(conn, { type: 'welcome', instanceId: id, protocol: this.protocol })
    this._broadcastDshInstances()

    ws.on('message', (raw) => {
      let msg; try { msg = JSON.parse(String(raw)) } catch { return }
      if (!msg || typeof msg !== 'object') return
      conn.lastSeenAt = Date.now()
      this._handleChromeMessage(conn, msg)
    })
    const onGone = () => {
      const cur = this.chrome.get(id)
      if (cur !== conn) return
      this.chrome.delete(id)
      // Release every tab this chrome owned on each DSH.
      for (const [key, owner] of Array.from(this.tabOwner.entries())) {
        if (key.startsWith(id + ':')) {
          const tabId = Number(key.slice(id.length + 1))
          this._sendDsh(owner, id, { type: 'tab_closed', instanceId: id, tabId })
          this.tabOwner.delete(key)
        }
      }
      for (const d of this.dsh.values()) this._send(d, { type: 'channel_close', chromeId: id })
      this._emit('chromeDisconnected', id)
    }
    ws.on('close', onGone)
    ws.on('error', onGone)
    return conn
  }

  _handleChromeMessage(conn, msg) {
    const id = conn.instanceId
    if (msg.type === 'pong' || msg.type === 'ping') {
      if (msg.type === 'ping') this._send(conn, { type: 'pong', ts: Date.now() })
      return
    }
    if (msg.type === 'hello') {
      conn.browserName = String(msg.browserName || 'Chrome')
      conn.version = String(msg.version || '')
      if (Array.isArray(msg.tabs)) this._ingestTabs(conn, msg.tabs)
      // Open a logical channel per DSH that now owns at least one tab of this chrome.
      this._openChannelsForChrome(conn)
      this._recomputeChromeOwnership(conn)
      return
    }
    if (msg.type === 'tabs_sync') {
      if (Array.isArray(msg.tabs)) {
        this._ingestTabs(conn, msg.tabs)
        this._openChannelsForChrome(conn)
        this._recomputeChromeOwnership(conn)
      }
      return
    }
    if (msg.type === 'assign_window') {
      const windowId = msg.windowId
      const target = String(msg.dshInstanceId || '')
      if (target && this.dsh.has(target)) this.windowOwner.set(winKey(id, windowId), target)
      else this.windowOwner.delete(winKey(id, windowId))
      this._recomputeChromeOwnership(conn)
      this._send(conn, { type: 'assign_window_ack', windowId, dshInstanceId: this.ownerOfWindow(id, windowId) })
      return
    }
    if (msg.type === 'tab_visibility' || msg.type === 'tab_updated') {
      this._ingestTabs(conn, [{ ...msg, tabId: msg.tabId }])
      this._openChannelsForChrome(conn)
      this._recomputeChromeOwnership(conn)
      return
    }
    if (msg.type === 'tab_closed') {
      const tabId = Number(msg.tabId)
      conn.tabs.delete(tabId)
      const key = tabKey(id, tabId)
      const owner = this.tabOwner.get(key)
      if (owner) this._sendDsh(owner, id, { type: 'tab_closed', instanceId: id, tabId })
      this.tabOwner.delete(key)
      return
    }
    if (msg.type === 'frame') {
      const tabId = Number(msg.tabId)
      const owner = this.tabOwner.get(tabKey(id, tabId))
      if (owner) this._sendDsh(owner, id, { type: 'frame', instanceId: id, tabId, data: msg.data, meta: msg.meta })
      return
    }
    if (msg.type === 'ai-cursor') {
      const tabId = Number(msg.tabId)
      const owner = this.tabOwner.get(tabKey(id, tabId))
      if (owner) {
        this._sendDsh(owner, id, {
          type: 'ai-cursor',
          instanceId: id,
          tabId,
          x: msg.x,
          y: msg.y,
          action: msg.action,
          label: msg.label,
          ripple: !!msg.ripple
        })
      }
      return
    }
    if (msg.type === 'rpc_result') {
      const route = this.rpcRoutes.get(String(msg.id))
      if (!route) return
      this.rpcRoutes.delete(String(msg.id))
      clearTimeout(route.timer)
      if (route.method === 'create_tab' && msg.ok && msg.result && msg.result.tabId !== undefined) {
        const createdWinId = msg.result.windowId
        if (createdWinId !== undefined && createdWinId !== null) {
          const wk = winKey(route.chromeId, createdWinId)
          if (!this.windowOwner.has(wk)) {
            this.windowOwner.set(wk, route.dshId)
          }
        }
        this._ingestTabs(conn, [msg.result])
        this._openChannelsForChrome(conn)
        this._recomputeChromeOwnership(conn)
      }
      const d = this.dsh.get(route.dshId)
      if (d) this._send(d, { type: 'rpc_result', chromeId: route.chromeId, id: route.originalId, ok: msg.ok, result: msg.result, error: msg.error, errorCode: msg.errorCode })
      return
    }
  }

  _ingestTabs(conn, rawTabs) {
    for (const item of rawTabs) {
      if (!item || typeof item !== 'object') continue
      const tabId = Number(item.tabId)
      if (!Number.isInteger(tabId)) continue
      const prev = conn.tabs.get(tabId)
      conn.tabs.set(tabId, {
        tabId,
        windowId: item.windowId !== undefined ? item.windowId : (prev ? prev.windowId : null),
        url: item.url !== undefined ? String(item.url || '') : (prev ? prev.url : ''),
        title: item.title !== undefined ? String(item.title || '') : (prev ? prev.title : ''),
        visibility: item.visibility !== undefined ? normalizeVisibility(item.visibility) : (prev ? prev.visibility : 'BG_TAB'),
        width: Number(item.width) > 0 ? Number(item.width) : (prev ? prev.width : 1280),
        height: Number(item.height) > 0 ? Number(item.height) : (prev ? prev.height : 800),
        attached: item.attached !== undefined ? !!item.attached : (prev ? prev.attached : false),
        muted: item.muted !== undefined ? !!item.muted : (prev ? prev.muted : undefined),
      })
    }
  }

  _openChannelsForChrome(conn) {
    const owners = new Set()
    for (const tab of conn.tabs.values()) {
      const o = this.ownerOfWindow(conn.instanceId, tab.windowId)
      if (o) owners.add(o)
    }
    if (owners.size === 0) {
      const def = this.defaultDshId()
      if (def) owners.add(def)
    }
    for (const dshId of owners) {
      if (!this.dsh.has(dshId)) continue
      this._sendDsh(dshId, conn.instanceId, { type: 'channel_open', instanceId: conn.instanceId, browserName: conn.browserName, version: conn.version })
    }
  }

  _recomputeChromeOwnership(conn) {
    const id = conn.instanceId
    for (const tab of conn.tabs.values()) {
      const key = tabKey(id, tab.tabId)
      const newOwner = this.ownerOfWindow(id, tab.windowId)
      const oldOwner = this.tabOwner.get(key) || null
      if (newOwner === oldOwner) {
        // steady state: push live updates to the current owner
        if (newOwner) this._sendDsh(newOwner, id, this._tabUpdatedPayload(id, tab))
        continue
      }
      if (oldOwner) this._sendDsh(oldOwner, id, { type: 'tab_closed', instanceId: id, tabId: tab.tabId })
      if (newOwner) {
        this.tabOwner.set(key, newOwner)
        this._openChannelsForChrome(conn)
        this._sendDsh(newOwner, id, this._tabUpdatedPayload(id, tab))
      } else {
        this.tabOwner.delete(key)
      }
    }
    // drop owners for tabs that vanished
    for (const key of Array.from(this.tabOwner.keys())) {
      if (!key.startsWith(id + ':')) continue
      const tabId = Number(key.slice(id.length + 1))
      if (!conn.tabs.has(tabId)) {
        const owner = this.tabOwner.get(key)
        if (owner) this._sendDsh(owner, id, { type: 'tab_closed', instanceId: id, tabId })
        this.tabOwner.delete(key)
      }
    }
  }

  _recomputeAllOwnership() {
    for (const conn of this.chrome.values()) {
      this._openChannelsForChrome(conn)
      this._recomputeChromeOwnership(conn)
    }
  }

  _tabUpdatedPayload(chromeId, tab) {
    return {
      type: 'tab_updated', instanceId: chromeId, tabId: tab.tabId, windowId: tab.windowId,
      url: tab.url, title: tab.title, visibility: tab.visibility,
      width: tab.width, height: tab.height, attached: tab.attached, muted: tab.muted,
    }
  }

  // ---- heartbeat -------------------------------------------------------
  startHeartbeat() {
    if (this._hbTimer) return
    this._hbTimer = setInterval(() => {
      const now = Date.now()
      for (const conn of [...this.dsh.values(), ...this.chrome.values()]) {
        if (now - conn.lastSeenAt > this.heartbeatTimeoutMs) { try { conn.ws.close(4001, 'heartbeat timeout') } catch {}; continue }
        this._send(conn, { type: 'ping', ts: now })
      }
    }, this.heartbeatMs)
    if (this._hbTimer && typeof this._hbTimer.unref === 'function') this._hbTimer.unref()
  }

  dispose() {
    if (this._hbTimer) { clearInterval(this._hbTimer); this._hbTimer = null }
    for (const [, route] of this.rpcRoutes) clearTimeout(route.timer)
    this.rpcRoutes.clear()
    for (const conn of [...this.dsh.values(), ...this.chrome.values()]) { try { conn.ws.close(1001, 'daemon disposed') } catch {} }
    this.dsh.clear(); this.chrome.clear(); this.tabOwner.clear(); this.windowOwner.clear()
  }
}