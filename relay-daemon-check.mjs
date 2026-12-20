/**
 * relay-daemon-check.mjs — in-memory assertions for RelayDaemonCore.
 *
 * Covers: registry + default instance, per-window ownership, drag inheritance,
 * cross-instance single-write lock, RPC id rewriting + result routing, and the
 * full offline-fallback flow (A->a,B->b | close a -> A falls back to b | close b
 * -> all waiting | reopen a -> A and B both on a).
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { RelayDaemonCore } from './relay-daemon-core.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

class FakeSocket extends EventEmitter {
  constructor() { super(); this.readyState = 1; this.peer = null }
  send(data) {
    if (this.readyState !== 1 || !this.peer || this.peer.readyState !== 1) return
    const copy = typeof data === 'string' ? data : Buffer.from(data)
    setImmediate(() => { if (this.peer && this.peer.readyState === 1) this.peer.emit('message', copy) })
  }
  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    setImmediate(() => this.emit('close'))
    if (this.peer && this.peer.readyState !== 3) { this.peer.readyState = 3; setImmediate(() => this.peer.emit('close')) }
  }
}
function pair() { const a = new FakeSocket(), b = new FakeSocket(); a.peer = b; b.peer = a; return { server: a, client: b } }

function attachDsh(core, id, displayName = id) {
  const { server, client } = pair()
  const received = []
  client.on('message', (raw) => received.push(JSON.parse(String(raw))))
  core.attachDsh(server, { dshInstanceId: id, displayName, protocol: 1 })
  return { id, received, send: (o) => client.send(JSON.stringify(o)), close: () => server.close(), _client: client }
}
function attachChrome(core, id, tabs) {
  const { server, client } = pair()
  const received = []
  client.on('message', (raw) => received.push(JSON.parse(String(raw))))
  core.attachChrome(server, { instanceId: id })
  client.send(JSON.stringify({ type: 'hello', instanceId: id, browserName: 'Chrome', version: '1', tabs })
)
  return { id, received, send: (o) => client.send(JSON.stringify(o)), close: () => server.close(), _client: client }
}
const ofType = (arr, type) => arr.filter((m) => m.type === type)
const lastOfType = (arr, type) => ofType(arr, type).at(-1)

async function run() {
  const core = new RelayDaemonCore({ heartbeatMs: 999999 })
  const tabs = [
    { tabId: 1, windowId: 100, url: 'https://a.example', title: 'A', visibility: 'VISIBLE', width: 1280, height: 800 },
    { tabId: 2, windowId: 200, url: 'https://b.example', title: 'B', visibility: 'BG_TAB', width: 1280, height: 800 },
  ]

  // 1. default instance: first DSH online owns every tab (single-instance zero-config)
  const a = attachDsh(core, 'a', 'DSH-A')
  const chromeA = attachChrome(core, 'chromeA', tabs)
  await sleep(30)
  assert.equal(core.defaultDshId(), 'a')
  assert.equal(core.ownerOfTab('chromeA', 1), 'a')
  assert.equal(core.ownerOfTab('chromeA', 2), 'a')
  assert.ok(ofType(a.received, 'channel_open').some((m) => m.chromeId === 'chromeA'), 'a got channel_open')
  assert.equal(ofType(a.received, 'tab_updated').length, 2, 'a owns both tabs')
  console.log('[PASS] 1. default instance owns all tabs (single instance)')

  // 2. second DSH online; default stays the first; new DSH owns nothing yet
  const b = attachDsh(core, 'b', 'DSH-B')
  await sleep(30)
  assert.equal(core.defaultDshId(), 'a')
  assert.equal(ofType(b.received, 'tab_updated').length, 0, 'b owns no tabs by default')
  assert.ok(lastOfType(chromeA.received, 'dsh_instances'), 'chrome got dsh_instances broadcast')
  assert.equal(lastOfType(chromeA.received, 'dsh_instances').instances.length, 2)
  console.log('[PASS] 2. second instance online, default unchanged, instance list broadcast')

  // 3. per-window assignment: window 200 -> b (tab 2 migrates a -> b)
  chromeA.send({ type: 'assign_window', windowId: 200, dshInstanceId: 'b' })
  await sleep(30)
  assert.equal(core.ownerOfTab('chromeA', 2), 'b')
  assert.equal(core.ownerOfTab('chromeA', 1), 'a')
  assert.ok(ofType(a.received, 'tab_closed').some((m) => m.tabId === 2), 'a released tab 2')
  assert.ok(ofType(b.received, 'tab_updated').some((m) => m.tabId === 2), 'b received tab 2')
  console.log('[PASS] 3. per-window assignment migrates the tab to its new owner')

  // 4. cross-instance single-write lock: b may not drive tab 1 (owned by a)
  b.send({ type: 'rpc', chromeId: 'chromeA', id: 'r-lock', method: 'act', params: { tabId: 1, steps: [] } })
  await sleep(30)
  const lockRes = lastOfType(b.received, 'rpc_result')
  assert.equal(lockRes.ok, false)
  assert.equal(lockRes.errorCode, 'EXTERNAL_TAB_LOCKED')
  console.log('[PASS] 4. cross-instance single-write lock rejects non-owner RPC')

  // 5. owner RPC: rewritten id forwarded to chrome, result routed back with original id
  a.send({ type: 'rpc', chromeId: 'chromeA', id: 'r-ok', method: 'snapshot', params: { tabId: 1 } })
  await sleep(30)
  const rpcReq = lastOfType(chromeA.received, 'rpc')
  assert.equal(rpcReq.method, 'snapshot')
  assert.ok(String(rpcReq.id).startsWith('grpc_'), 'daemon rewrote the rpc id')
  chromeA.send({ type: 'rpc_result', id: rpcReq.id, ok: true, result: { url: 'https://a.example', elements: [] } })
  await sleep(30)
  const okRes = ofType(a.received, 'rpc_result').find((m) => m.id === 'r-ok')
  assert.ok(okRes && okRes.ok && okRes.result.url === 'https://a.example', 'result routed back to owner with original id')
  console.log('[PASS] 5. owner RPC id rewrite + result routing')

  // 6. drag inheritance: tab 2 dragged window 200 -> new window 201, extension assigns 201 -> b
  chromeA.send({ type: 'assign_window', windowId: 201, dshInstanceId: 'b' })
  chromeA.send({ type: 'tab_updated', instanceId: 'chromeA', tabId: 2, windowId: 201, url: 'https://b.example', title: 'B', visibility: 'BG_TAB' })
  await sleep(30)
  assert.equal(core.ownerOfTab('chromeA', 2), 'b', 'dragged tab keeps b ownership on the new window')
  console.log('[PASS] 6. drag inheritance keeps the owner across the new window')

  // 7. offline fallback: make ownership explicit A(100)->a, B(201)->b, then close a
  chromeA.send({ type: 'assign_window', windowId: 100, dshInstanceId: 'a' })
  await sleep(20)
  a.close()
  await sleep(40)
  assert.equal(core.defaultDshId(), 'b')
  assert.equal(core.ownerOfTab('chromeA', 1), 'b', 'window A fell back to b after a went offline')
  assert.ok(ofType(b.received, 'tab_updated').some((m) => m.tabId === 1), 'b now owns tab 1')
  console.log('[PASS] 7. owner offline -> window falls back to the default online instance')

  // 8. all offline: both windows wait (no owner)
  b.close()
  await sleep(40)
  assert.equal(core.defaultDshId(), null)
  assert.equal(core.ownerOfTab('chromeA', 1), null)
  assert.equal(core.ownerOfTab('chromeA', 2), null)
  console.log('[PASS] 8. all instances offline -> every window waits')

  // 9. reopen a: becomes default; A(explicit a) -> a, B(explicit b, offline) -> default a
  const a2 = attachDsh(core, 'a', 'DSH-A')
  await sleep(40)
  assert.equal(core.defaultDshId(), 'a')
  assert.equal(core.ownerOfTab('chromeA', 1), 'a')
  assert.equal(core.ownerOfTab('chromeA', 2), 'a')
  assert.ok(ofType(a2.received, 'tab_updated').some((m) => m.tabId === 1), 'reopened a owns tab 1')
  assert.ok(ofType(a2.received, 'tab_updated').some((m) => m.tabId === 2), 'reopened a owns tab 2')
  console.log('[PASS] 9. instance reconnect -> both windows attach to the new default')

  core.dispose()
  console.log('\nALL RELAY DAEMON CORE CHECKS PASSED!')
}

run().catch((e) => { console.error(e); process.exit(1) })