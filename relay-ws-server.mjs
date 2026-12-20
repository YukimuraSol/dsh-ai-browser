/**
 * relay-ws-server.mjs — zero-dependency WebSocket (RFC6455) + HTTP server.
 *
 * Uses only Node built-ins (http / crypto / events). The standalone Relay Hub
 * Daemon must run as a detached process with NO node_modules, so it cannot
 * import the 'ws' package. This implements just enough of RFC6455: handshake,
 * masked client frames (text/binary/ping/pong/close) with fragmentation, and
 * unmasked server frames. Payloads here are UTF-8 JSON text; base64 screencast
 * frames travel inside JSON, so no binary hot path is required.
 */

import http from 'node:http'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

function acceptKey(key) {
  return crypto.createHash('sha1').update(String(key) + WS_GUID).digest('base64')
}

export class RelaySocket extends EventEmitter {
  constructor(netSocket) {
    super()
    this.net = netSocket
    this.readyState = 1 // OPEN
    this._buf = Buffer.alloc(0)
    this._frags = []
    this._fragOp = 0
    this._closedEmitted = false
    netSocket.on('data', (chunk) => this._onData(chunk))
    netSocket.on('close', () => this._emitClose())
    netSocket.on('error', () => this._emitClose())
  }

  _emitClose() {
    if (this._closedEmitted) return
    this._closedEmitted = true
    this.readyState = 3
    this.emit('close')
  }

  _onData(chunk) {
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk
    while (true) {
      const frame = this._readFrame()
      if (!frame) break
      this._handleFrame(frame)
    }
  }

  _readFrame() {
    const b = this._buf
    if (b.length < 2) return null
    const fin = (b[0] & 0x80) !== 0
    const opcode = b[0] & 0x0f
    const masked = (b[1] & 0x80) !== 0
    let len = b[1] & 0x7f
    let offset = 2
    if (len === 126) {
      if (b.length < offset + 2) return null
      len = b.readUInt16BE(offset); offset += 2
    } else if (len === 127) {
      if (b.length < offset + 8) return null
      const big = b.readBigUInt64BE(offset); offset += 8
      len = Number(big)
    }
    let mask = null
    if (masked) {
      if (b.length < offset + 4) return null
      mask = b.subarray(offset, offset + 4); offset += 4
    }
    if (b.length < offset + len) return null
    let payload = b.subarray(offset, offset + len)
    if (mask) {
      const out = Buffer.allocUnsafe(len)
      for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3]
      payload = out
    } else {
      payload = Buffer.from(payload)
    }
    this._buf = b.subarray(offset + len)
    return { fin, opcode, payload }
  }

  _handleFrame({ fin, opcode, payload }) {
    if (opcode === 0x8) { // close
      this.close()
      return
    }
    if (opcode === 0x9) { // ping -> pong
      this._writeFrame(0xA, payload)
      return
    }
    if (opcode === 0xA) { this.emit('pong'); return } // pong
    if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
      if (opcode !== 0x0) { this._fragOp = opcode; this._frags = [payload] }
      else this._frags.push(payload)
      if (!fin) return
      const full = this._frags.length === 1 ? this._frags[0] : Buffer.concat(this._frags)
      const op = this._fragOp
      this._frags = []; this._fragOp = 0
      this.emit('message', op === 0x1 ? full.toString('utf8') : full)
    }
  }

  _writeFrame(opcode, payload) {
    if (this.readyState !== 1) return
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8')
    const len = data.length
    let header
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len])
    } else if (len < 65536) {
      header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2)
    } else {
      header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2)
    }
    try { this.net.write(Buffer.concat([header, data])) } catch {}
  }

  send(data) {
    if (typeof data === 'string') this._writeFrame(0x1, data)
    else this._writeFrame(0x2, data)
  }
  ping() { this._writeFrame(0x9, Buffer.alloc(0)) }
  close(code = 1000, reason = '') {
    if (this.readyState === 3) return
    this.readyState = 2
    const r = Buffer.from(String(reason), 'utf8')
    const payload = Buffer.alloc(2 + r.length)
    payload.writeUInt16BE(code, 0); r.copy(payload, 2)
    this._writeFrame(0x8, payload)
    this.readyState = 3
    try { this.net.end() } catch {}
    this._emitClose()
  }
}

export function createRelayHttpServer({ onRequest, onUpgrade, shouldAccept } = {}) {
  const server = http.createServer((req, res) => {
    if (onRequest) return onRequest(req, res)
    res.writeHead(404); res.end()
  })
  server.on('upgrade', (req, socket, head) => {
    const key = req.headers['sec-websocket-key']
    if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      try { socket.destroy() } catch {}
      return
    }
    // Pre-handshake gate: reject plain web pages / bad tokens BEFORE sending 101.
    if (typeof shouldAccept === 'function' && shouldAccept(req) === false) {
      try { socket.destroy() } catch {}
      return
    }
    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(key)}`,
      '\r\n',
    ].join('\r\n')
    try { socket.write(headers) } catch { return }
    const ws = new RelaySocket(socket)
    if (head && head.length) ws._onData(head)
    if (onUpgrade) onUpgrade(ws, req)
  })
  return server
}

export function isLoopbackRequest(req) {
  const host = String((req && req.headers && req.headers.host) || '')
  const remote = String((req && req.socket && req.socket.remoteAddress) || '')
  const hostOk = /^\[?(127\.0\.0\.1|localhost|::1)\]?(:\d+)?$/i.test(host.trim())
  const remoteOk = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
  return hostOk || remoteOk
}

export function isExtensionOrigin(req) {
  const raw = req && req.headers && req.headers.origin
  const origin = String(Array.isArray(raw) ? raw[0] || '' : raw || '')
  return /^(chrome-extension|edge-extension|moz-extension|extension):\/\//i.test(origin)
}