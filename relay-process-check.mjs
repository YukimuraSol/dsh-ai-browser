/**
 * relay-process-check.mjs — real-process checks for the standalone daemon:
 * single-instance bind, health, token/extension-origin handshake gates,
 * graceful shutdown, idle self-exit, and protocol version handoff.
 * Uses a zero-dependency mini WS client (shared RFC6455 codec).
 */
import assert from 'node:assert/strict'
import net from 'node:net'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { RelaySocket } from './relay-ws-server.mjs'
import { relayHealthUrl, relayWsUrl, ensureRelayToken, RELAY_HOST, RELAY_PORT } from './relay-daemon-core.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DAEMON = join(__dirname, 'relay-daemon.mjs')
const token = ensureRelayToken()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const children = []
function spawnDaemon(env = {}) {
  const c = spawn(process.execPath, [DAEMON], { env: { ...process.env, ...env }, stdio: 'ignore' })
  children.push(c)
  return c
}
async function probe() {
  try { const r = await fetch(relayHealthUrl()); if (!r.ok) return null; const j = await r.json(); return j.ok ? j : null } catch { return null }
}
async function waitHealth(timeoutMs = 8000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) { const h = await probe(); if (h) return h; await sleep(150) }
  return null
}
async function waitExit(child, timeoutMs = 6000) {
  if (child.exitCode !== null || child.signalCode) return child.exitCode
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve('TIMEOUT'), timeoutMs)
    child.once('exit', (code) => { clearTimeout(t); resolve(code) })
  })
}
function wsConnect(url, { origin } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const key = crypto.randomBytes(16).toString('base64')
    const sock = net.connect(Number(u.port), u.hostname)
    let settled = false
    const fail = (e) => { if (settled) return; settled = true; clearTimeout(timer); try { sock.destroy() } catch {}; reject(e) }
    const timer = setTimeout(() => fail(new Error('handshake timeout')), 4000)
    sock.once('connect', () => {
      const lines = [`GET ${u.pathname}${u.search} HTTP/1.1`, `Host: ${u.host}`, 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Key: ${key}`, 'Sec-WebSocket-Version: 13', origin ? `Origin: ${origin}` : null].filter(Boolean).join('\r\n') + '\r\n\r\n'
      sock.write(lines)
    })
    let buf = Buffer.alloc(0)
    sock.on('data', (c) => {
      if (settled) return
      buf = Buffer.concat([buf, c])
      const idx = buf.indexOf('\r\n\r\n')
      if (idx < 0) return
      const head = buf.subarray(0, idx).toString()
      const rest = buf.subarray(idx + 4)
      settled = true; clearTimeout(timer)
      const ws = new RelaySocket(sock)
      if (rest.length) ws._onData(rest)
      resolve({ ws, head })
    })
    sock.on('error', fail)
    sock.on('close', () => { if (!settled) fail(new Error('rejected: closed before 101')) })
  })
}
function nextMessage(ws, type, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no message ' + type)), timeoutMs)
    const onMsg = (raw) => {
      const m = JSON.parse(String(raw))
      if (m.type === type) { clearTimeout(t); ws.off('message', onMsg); resolve(m) }
    }
    ws.on('message', onMsg)
  })
}

async function run() {
  // 1. spawn daemon A, health ok
  const A = spawnDaemon()
  const h = await waitHealth()
  assert.ok(h && h.ok && h.service === 'dsh-ai-browser-relay', 'daemon healthy')
  assert.equal(h.protocol, 1)
  console.log('[PASS] 1. daemon spawn + health')

  // 2. second daemon on same port must yield (EADDRINUSE -> exit 0)
  const B = spawnDaemon()
  const bCode = await waitExit(B)
  assert.equal(bCode, 0, 'second daemon yielded with exit 0')
  console.log('[PASS] 2. single-instance port bind (second instance yields)')

  // 3. DSH handshake with valid token
  const dsh = await wsConnect(relayWsUrl('dsh', { dshInstanceId: 'a', displayName: 'A', protocol: '1', token }))
  assert.ok(dsh.head.includes('101'), 'dsh handshake 101')
  const welcome = await nextMessage(dsh.ws, 'dsh_welcome')
  assert.equal(welcome.dshInstanceId, 'a')
  dsh.ws.close()
  console.log('[PASS] 3. DSH handshake with valid token')

  // 4. DSH handshake with wrong token rejected pre-101
  await assert.rejects(() => wsConnect(relayWsUrl('dsh', { dshInstanceId: 'x', protocol: '1', token: 'wrong' })), /rejected|handshake|close|ECONN/i)
  console.log('[PASS] 4. wrong token rejected before 101')

  // 5. extension origin accepted
  const ext = await wsConnect(relayWsUrl('relay', { instanceId: 'chromeA' }), { origin: 'chrome-extension://abcdefghijklmnop' })
  assert.ok(ext.head.includes('101'))
  const w2 = await nextMessage(ext.ws, 'welcome')
  assert.equal(w2.instanceId, 'chromeA')
  ext.ws.close()
  console.log('[PASS] 5. extension origin accepted + welcome')

  // 6. plain web page rejected pre-101
  await assert.rejects(() => wsConnect(relayWsUrl('relay', { instanceId: 'evil' }), { origin: 'http://evil.example' }), /rejected|handshake|close|ECONN/i)
  console.log('[PASS] 6. plain web page rejected before 101')

  // 7. graceful shutdown via token
  await fetch(`http://${RELAY_HOST}:${RELAY_PORT}/shutdown`, { method: 'POST', headers: { 'x-relay-token': token }, body: '{}' })
  const aCode = await waitExit(A)
  assert.equal(aCode, 0, 'daemon exited on shutdown')
  console.log('[PASS] 7. graceful shutdown')

  // 8. idle self-exit (no DSH client within IDLE_MS)
  const C = spawnDaemon({ DSH_AI_BROWSER_RELAY_IDLE_MS: '1200' })
  await waitHealth()
  const cCode = await waitExit(C, 8000)
  assert.equal(cCode, 0, 'idle daemon self-exited')
  console.log('[PASS] 8. idle self-exit')

  // 9. version handoff: newer DSH protocol makes old daemon yield
  const D = spawnDaemon()
  await waitHealth()
  const newer = await wsConnect(relayWsUrl('dsh', { dshInstanceId: 'n', displayName: 'N', protocol: '2', token }))
  const dCode = await waitExit(D)
  assert.equal(dCode, 0, 'old daemon yielded to newer protocol')
  newer.ws.close()
  console.log('[PASS] 9. protocol version handoff')

  console.log('\nALL RELAY PROCESS CHECKS PASSED!')
}

run().catch((e) => { console.error(e); process.exitCode = 1 }).finally(() => {
  for (const c of children) { try { c.kill('SIGKILL') } catch {} }
})