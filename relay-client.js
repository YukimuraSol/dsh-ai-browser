/**
 * relay-client.js — DSH-side client of the standalone local Relay Hub Daemon.
 *
 * Bootstraps the single shared daemon (probe health, version handoff, detached
 * spawn), performs the token handshake, and multiplexes each real Chrome
 * instance into a VIRTUAL extension socket fed into the existing
 * ExternalRelayHub. The hub and BrowserManager keep working unchanged: the
 * sidebar UI and all Agent tools stay exactly the same.
 */

import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import {
  RELAY_PROTOCOL_VERSION, RELAY_HOST, RELAY_PORT,
  ensureRelayToken, relayHealthUrl, relayWsUrl,
} from './relay-daemon-core.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function probeHealth(timeoutMs = 1200) {
  try {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), timeoutMs)
    const res = await fetch(relayHealthUrl(), { signal: ctrl.signal })
    clearTimeout(t)
    if (!res.ok) return null
    const j = await res.json()
    return j && j.ok ? j : null
  } catch { return null }
}

async function requestShutdown(token) {
  try {
    await fetch(`http://${RELAY_HOST}:${RELAY_PORT}/shutdown`, {
      method: 'POST', headers: { 'x-relay-token': token, 'content-type': 'application/json' }, body: '{}',
    })
  } catch {}
  for (let i = 0; i < 30; i++) {
    const h = await probeHealth(400)
    if (!h) return true
    await sleep(200)
  }
  return false
}

/** A virtual extension socket handed to ExternalRelayHub.handleConnection. */
class VirtualExtensionSocket extends EventEmitter {
  constructor(client, chromeId) {
    super()
    this.client = client
    this.chromeId = chromeId
    this.readyState = 1
  }
  send(data) {
    let msg
    try { msg = JSON.parse(String(data)) } catch { return }
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'ping') { // answer hub heartbeat locally
      this.emit('message', JSON.stringify({ type: 'pong', instanceId: this.chromeId, ts: msg.ts }))
      return
    }
    if (msg.type === 'welcome') return // hub greeting needs no daemon round-trip
    if (msg.type === 'rpc' || msg.type === 'watch') {
      this.client._sendToDaemon({ ...msg, chromeId: this.chromeId })
      return
    }
    // any other hub->extension payload (ignore by default)
  }
  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    this.emit('close')
  }
  // daemon -> hub
  _deliver(obj) {
    if (this.readyState === 1) this.emit('message', JSON.stringify(obj))
  }
}

export class RelayClient {
  constructor({ packageDir, relayHub, dshInstanceId, displayName = '', protocol = RELAY_PROTOCOL_VERSION } = {}) {
    this.packageDir = packageDir
    this.relayHub = relayHub
    this.dshInstanceId = String(dshInstanceId)
    this.displayName = displayName || this.dshInstanceId
    this.protocol = protocol
    this.token = ensureRelayToken()
    this.ws = null
    this.channels = new Map() // chromeId -> VirtualExtensionSocket
    this.dshInstances = []
    this.defaultDshInstanceId = null
    this._disposed = false
    this._reconnectDelay = 500
    this._connecting = null
  }

  async start() {
    await this._ensureDaemon()
    await this._connect()
    return this
  }

  async _ensureDaemon() {
    const health = await probeHealth()
    if (health) {
      if (this.protocol > (Number(health.protocol) || 0)) {
        // Newer plugin protocol: ask the older daemon to yield, then respawn.
        await requestShutdown(this.token)
      } else {
        return // reuse the already-running shared daemon
      }
    }
    const daemonPath = join(this.packageDir, 'relay-daemon.mjs')
    try {
      const child = spawn(process.execPath, [daemonPath], {
        detached: true, stdio: 'ignore', cwd: this.packageDir, windowsHide: true,
      })
      child.unref()
    } catch {}
    for (let i = 0; i < 50; i++) {
      const h = await probeHealth(500)
      if (h) return
      await sleep(200)
    }
  }

  async _connect() {
    if (this._disposed) return
    if (this._connecting) return this._connecting
    this._connecting = (async () => {
      const url = relayWsUrl('dsh', {
        dshInstanceId: this.dshInstanceId,
        displayName: this.displayName,
        protocol: String(this.protocol),
        token: this.token,
      })
      const ws = new WebSocket(url)
      this.ws = ws
      ws.on('open', () => { this._reconnectDelay = 500 })
      ws.on('message', (raw) => {
        let msg; try { msg = JSON.parse(String(raw)) } catch { return }
        if (msg && typeof msg === 'object') this._onDaemonMessage(msg)
      })
      const onGone = () => {
        if (this.ws === ws) this.ws = null
        this._dropAllChannels()
        if (!this._disposed) this._scheduleReconnect()
      }
      ws.on('close', onGone)
      ws.on('error', onGone)
    })()
    try { await this._connecting } finally { this._connecting = null }
  }

  _scheduleReconnect() {
    if (this._disposed) return
    const delay = Math.min(this._reconnectDelay, 8000)
    this._reconnectDelay = Math.min(this._reconnectDelay * 2, 8000)
    setTimeout(async () => {
      if (this._disposed) return
      await this._ensureDaemon()
      await this._connect()
    }, delay).unref?.()
  }

  _sendToDaemon(obj) {
    if (this.ws && this.ws.readyState === 1) {
      try { this.ws.send(JSON.stringify(obj)) } catch {}
    }
  }

  _onDaemonMessage(msg) {
    if (msg.type === 'ping') { this._sendToDaemon({ type: 'pong', ts: msg.ts }); return }
    if (msg.type === 'dsh_welcome') return
    if (msg.type === 'dsh_instances') {
      this.dshInstances = Array.isArray(msg.instances) ? msg.instances : []
      this.defaultDshInstanceId = msg.defaultDshInstanceId || null
      return
    }
    const chromeId = String(msg.chromeId || msg.instanceId || '')
    if (!chromeId) return
    if (msg.type === 'channel_open') { this._openChannel(chromeId, msg); return }
    if (msg.type === 'channel_close') { this._closeChannel(chromeId); return }
    const ch = this.channels.get(chromeId)
    if (ch) ch._deliver(msg)
  }

  _openChannel(chromeId, meta) {
    if (this.channels.has(chromeId)) return
    const sock = new VirtualExtensionSocket(this, chromeId)
    this.channels.set(chromeId, sock)
    this.relayHub.handleConnection(sock, { instanceId: chromeId, dshPort: 0 })
    sock._deliver({ type: 'hello', instanceId: chromeId, browserName: meta.browserName || 'Chrome', version: meta.version || '', tabs: [] })
  }
  _closeChannel(chromeId) {
    const ch = this.channels.get(chromeId)
    if (!ch) return
    this.channels.delete(chromeId)
    ch.close()
  }
  _dropAllChannels() {
    for (const id of Array.from(this.channels.keys())) this._closeChannel(id)
  }

  getStatus() {
    return {
      connected: !!(this.ws && this.ws.readyState === 1),
      dshInstanceId: this.dshInstanceId,
      defaultDshInstanceId: this.defaultDshInstanceId,
      dshInstances: this.dshInstances,
      channels: this.channels.size,
    }
  }

  dispose() {
    this._disposed = true
    this._dropAllChannels()
    try { this.ws && this.ws.close() } catch {}
    this.ws = null
  }
}