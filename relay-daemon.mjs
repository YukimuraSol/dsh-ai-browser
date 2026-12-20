/**
 * relay-daemon.mjs — standalone local Relay Hub Daemon process.
 *
 * Runs fully detached with zero npm dependencies. Binds a single fixed loopback
 * port. Browser extensions connect with role=relay (extension-origin + loopback),
 * DSH instances connect with role=dsh (per-user token + loopback). Supports
 * graceful version handoff (a newer DSH protocol asks the old daemon to exit)
 * and idle self-exit when no DSH client stays connected.
 *
 * Started by relay-client.js via spawn(detached). Do not run with extra deps.
 */

import fs from 'node:fs'
import {
  RelayDaemonCore, RELAY_PROTOCOL_VERSION, RELAY_PORT, RELAY_HOST,
  RELAY_PID_FILE, ensureRelayToken,
} from './relay-daemon-core.mjs'
import { createRelayHttpServer, isLoopbackRequest, isExtensionOrigin } from './relay-ws-server.mjs'

const IDLE_EXIT_MS = Number(process.env.DSH_AI_BROWSER_RELAY_IDLE_MS) > 0
  ? Number(process.env.DSH_AI_BROWSER_RELAY_IDLE_MS)
  : 5 * 60 * 1000
const token = ensureRelayToken()
const startedAt = Date.now()
const core = new RelayDaemonCore({ protocol: RELAY_PROTOCOL_VERSION })
let lastDshSeenAt = Date.now()
core.on('dshChanged', () => { lastDshSeenAt = Date.now() })

function writeJson(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = ''
    req.on('data', (c) => { data += c; if (data.length > 65536) req.destroy() })
    req.on('end', () => resolve(data))
    req.on('error', () => resolve(''))
  })
}

let shuttingDown = false
function gracefulShutdown(exitCode = 0) {
  if (shuttingDown) return
  shuttingDown = true
  try { core.dispose() } catch {}
  try { server.close(() => process.exit(exitCode)) } catch { process.exit(exitCode) }
  setTimeout(() => process.exit(exitCode), 1500).unref()
}

const server = createRelayHttpServer({
  onRequest: async (req, res) => {
    if (!isLoopbackRequest(req)) { writeJson(res, 403, { ok: false, error: 'forbidden' }); return }
    const u = new URL(req.url || '/', `http://${RELAY_HOST}:${RELAY_PORT}`)
    if (u.pathname === '/health') {
      writeJson(res, 200, {
        ok: true, service: 'dsh-ai-browser-relay', protocol: core.protocol,
        startedAt, pid: process.pid,
        defaultDshInstanceId: core.defaultDshId(), instances: core.listDshInstances(),
      })
      return
    }
    if (u.pathname === '/shutdown' && String(req.method).toUpperCase() === 'POST') {
      const body = await readBody(req)
      const supplied = String(req.headers['x-relay-token'] || '') || (() => { try { return JSON.parse(body || '{}').token || '' } catch { return '' } })()
      if (supplied !== token) { writeJson(res, 403, { ok: false, error: 'bad_token' }); return }
      writeJson(res, 200, { ok: true, shuttingDown: true })
      setTimeout(() => gracefulShutdown(0), 50)
      return
    }
    writeJson(res, 404, { ok: false, error: 'not_found' })
  },
  shouldAccept: (req) => {
    if (!isLoopbackRequest(req)) return false
    let u
    try { u = new URL(req.url || '/', `http://${RELAY_HOST}:${RELAY_PORT}`) } catch { return false }
    if (u.pathname !== '/relay') return false
    const role = u.searchParams.get('role') || ''
    if (role === 'relay') return isExtensionOrigin(req)
    if (role === 'dsh') return (u.searchParams.get('token') || '') === token
    return false
  },
  onUpgrade: (ws, req) => {
    const u = new URL(req.url || '/', `http://${RELAY_HOST}:${RELAY_PORT}`)
    const role = u.searchParams.get('role') || ''
    if (role === 'relay') {
      core.attachChrome(ws, { instanceId: u.searchParams.get('instanceId') || '' })
      return
    }
    if (role === 'dsh') {
      const proto = Number(u.searchParams.get('protocol')) || 1
      core.attachDsh(ws, {
        dshInstanceId: u.searchParams.get('dshInstanceId') || '',
        displayName: u.searchParams.get('displayName') || '',
        protocol: proto,
      })
      // Version handoff: a newer DSH protocol asks this older daemon to yield.
      if (proto > core.protocol) setTimeout(() => gracefulShutdown(0), 300)
      return
    }
    ws.close(4003, 'unknown role')
  },
})

server.on('error', (err) => {
  // Port already bound by another live daemon: yield quietly (single-instance).
  process.exit(err && err.code === 'EADDRINUSE' ? 0 : 1)
})

server.listen(RELAY_PORT, RELAY_HOST, () => {
  try { fs.writeFileSync(RELAY_PID_FILE, String(process.pid), { mode: 0o600 }) } catch {}
})

const idleTimer = setInterval(() => {
  if (core.dsh.size === 0 && Date.now() - lastDshSeenAt >= IDLE_EXIT_MS) gracefulShutdown(0)
}, Math.min(30000, Math.max(1000, Math.floor(IDLE_EXIT_MS / 4)))
)
if (idleTimer && typeof idleTimer.unref === 'function') idleTimer.unref()

process.on('SIGINT', () => gracefulShutdown(0))
process.on('SIGTERM', () => gracefulShutdown(0))