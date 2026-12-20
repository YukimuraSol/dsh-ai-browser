/**
 * Automated Mock-WS test suite for dsh-ai-browser External Chrome Extension Relay.
 * Zero external dependencies — runs directly with `node external-relay-check.mjs`.
 *
 * Covers:
 *  1. Origin policy (chrome-extension:// allowed on loopback, denied on non-loopback)
 *  2. Mock Chrome extension WS relay <-> ExternalRelayHub <-> BrowserManager integration
 *  3. browser_status (sidebar + externalBrowsers) & merged tab_list
 *  4. Unique streaming condition (connected && sidebar watching && VISIBLE) & no auto-focus/auto-close
 *  5. Global single-write lock (EXTERNAL_TAB_LOCKED) & tab_close never closes real Chrome tab
 *  6. Viewport disabled on external tab
 *  7. Running-mode context injection: debounce cancel on quick return, debounce fire, tool-error dedup, immediate disconnect/revoke/close
 *  8. Idle-mode baseline diff: all 6 matrix scenarios + zero wake during idle + chronological order + freeze on revoke/close
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { isLocalOrigin } from './origin-policy.js'
import { ExternalRelayHub, makeExternalPageId } from './external-relay-hub.js'
import { BrowserManager } from './browser-manager.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(cond, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond()) return true
    await sleep(10)
  }
  return false
}

class FakeSocket extends EventEmitter {
  constructor() {
    super()
    this.readyState = 1 // OPEN
    this.peer = null
  }
  send(data) {
    if (this.readyState !== 1 || !this.peer || this.peer.readyState !== 1) return
    const copy = typeof data === 'string' ? data : Buffer.from(data)
    setImmediate(() => {
      if (this.peer && this.peer.readyState === 1) {
        this.peer.emit('message', copy)
      }
    })
  }
  close(code = 1000, reason = '') {
    if (this.readyState === 3) return
    this.readyState = 3
    setImmediate(() => this.emit('close', code, reason))
    if (this.peer && this.peer.readyState !== 3) {
      this.peer.readyState = 3
      setImmediate(() => this.peer.emit('close', code, reason))
    }
  }
}

function createSocketPair() {
  const a = new FakeSocket()
  const b = new FakeSocket()
  a.peer = b
  b.peer = a
  return { serverWs: a, clientWs: b }
}

class MockExtensionClient {
  constructor(relayHub, instanceId) {
    this.relayHub = relayHub
    this.instanceId = instanceId
    this.ws = null
    this.watchEvents = []
    this.rpcCalls = []
  }

  async connect(initialTabs = []) {
    const { serverWs, clientWs } = createSocketPair()
    this.ws = clientWs
    this.relayHub.handleConnection(serverWs, { instanceId: this.instanceId, dshPort: 4000 })

    clientWs.on('message', (raw) => {
      const msg = JSON.parse(String(raw))
      if (msg.type === 'ping') {
        this.send({ type: 'pong', instanceId: this.instanceId, ts: msg.ts })
      } else if (msg.type === 'watch') {
        this.watchEvents.push(msg)
      } else if (msg.type === 'rpc') {
        this.rpcCalls.push(msg)
        if (msg.method === 'snapshot') {
          this.send({
            type: 'rpc_result',
            instanceId: this.instanceId,
            id: msg.id,
            ok: true,
            result: { url: 'https://example.com/app', title: 'Mock App', elements: [{ tag: 'button', text: 'OK', selector: '#ok' }] }
          })
        } else if (msg.method === 'act') {
          this.send({
            type: 'rpc_result',
            instanceId: this.instanceId,
            id: msg.id,
            ok: true,
            result: { ok: true, results: [{ index: 0, action: 'click', ok: true }], url: 'https://example.com/app', title: 'Mock App' }
          })
        } else if (msg.method === 'activate_tab') {
          this.send({
            type: 'rpc_result',
            instanceId: this.instanceId,
            id: msg.id,
            ok: true,
            result: { ok: true, tabId: (msg.params && msg.params.tabId) }
          })
        } else {
          this.send({
            type: 'rpc_result',
            instanceId: this.instanceId,
            id: msg.id,
            ok: true,
            result: { ok: true }
          })
        }
      }
    })

    this.send({
      type: 'hello',
      instanceId: this.instanceId,
      browserName: 'Chrome-Mock',
      version: '0.1.0',
      tabs: initialTabs
    })
    await sleep(20)
  }

  send(obj) {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify(obj))
    }
  }

  async close() {
    if (!this.ws) return
    this.ws.close()
    await sleep(20)
  }
}

async function run() {
  // 1. Origin policy check
  assert.equal(isLocalOrigin({ headers: { host: '127.0.0.1:4000', origin: 'chrome-extension://abcdefg' } }), true, 'chrome-extension on loopback must be allowed')
  assert.equal(isLocalOrigin({ headers: { host: 'example.com:4000', origin: 'chrome-extension://abcdefg' } }), false, 'chrome-extension on non-loopback must be denied')
  assert.equal(isLocalOrigin({ headers: { host: '127.0.0.1:4000', origin: 'https://evil.example' } }), false, 'remote origin must be denied')
  console.log('[PASS] 1. origin-policy chrome-extension loopback guard')

  const relayHub = new ExternalRelayHub({ heartbeatMs: 60000, heartbeatTimeoutMs: 120000 })
  const notices = []
  const manager = new BrowserManager({
    relayHub,
    visibilityDebounceMs: 120,
    onContextNotice: (n) => notices.push(n)
  })

  const instId = 'chrome-test'
  const extPageId = makeExternalPageId(instId, 101)
  const extPageId2 = makeExternalPageId(instId, 102)

  const ext = new MockExtensionClient(relayHub, instId)
  await ext.connect([
    { tabId: 101, windowId: 1, url: 'https://example.com/app', title: 'Mock App', active: true, visibility: 'VISIBLE', width: 1440, height: 900 },
    { tabId: 102, windowId: 1, url: 'https://example.com/bg', title: 'Background Tab', active: false, visibility: 'BG_TAB', width: 1440, height: 900 }
  ])
  assert.ok(await waitFor(() => relayHub.isInstanceConnected(instId) && relayHub.getTab(extPageId)))
  console.log('[PASS] 2. Mock Chrome extension WS relay connected & synced tabs')

  // 3. browser_status & tab_list
  const st0 = await manager.getStatus('sessA')
  assert.equal(st0.externalBrowsers.length, 1)
  assert.equal(st0.externalBrowsers[0].tabs.length, 2)
  const tabList0 = await manager.manageControl('sessA', 'tab_list', {})
  assert.ok(tabList0.tabs.some((t) => t.pageId === extPageId && t.source === 'external' && t.visibility === 'VISIBLE'))
  assert.ok(tabList0.tabs.some((t) => t.pageId === extPageId2 && t.source === 'external' && t.visibility === 'BG_TAB'))
  console.log('[PASS] 3. browser_status & merged tab_list include external tabs with visibility')

  // 4. Takeover + sidebar client watching + streaming condition + global single-write lock
  const sidebarMsgsA = []
  const fakeClientA = { visible: true, pageId: extPageId, send: (m) => sidebarMsgsA.push(m), sendBinary: () => {} }
  manager.addClient('sessA', extPageId, fakeClientA)
  assert.ok(await waitFor(() => ext.watchEvents.some((w) => w.tabId === 101 && w.active === true)))
  assert.equal(ext.watchEvents[ext.watchEvents.length - 1].active, true, 'must start watch when sidebar visible & tab VISIBLE')

  const takeA = await manager.manageControl('sessA', 'tab_takeover', { pageId: extPageId })
  assert.equal(takeA.aiControlledPageId, extPageId)
  assert.equal(takeA.source, 'external')

  // Global single-write lock: sessB must be rejected with EXTERNAL_TAB_LOCKED
  const takeB = await manager.manageControl('sessB', 'tab_takeover', { pageId: extPageId })
  assert.equal(takeB.ok, false)
  assert.equal(takeB.errorCode, 'EXTERNAL_TAB_LOCKED')

  // Viewport switch on external tab must be disabled
  const vpRes = await manager.manageControl('sessA', 'viewport', { viewport: 'mobile' })
  assert.equal(vpRes.ok, false)
  assert.equal(vpRes.errorCode, 'EXTERNAL_VIEWPORT_LOCKED')

  // Snapshot & act over RPC when VISIBLE
  const snapRes = await manager.snapshot('sessA', {})
  assert.equal(snapRes.source, 'external')
  assert.equal(snapRes.title, 'Mock App')
  const actRes = await manager.act('sessA', [{ action: 'click', selector: '#ok' }])
  assert.equal(actRes.ok, true)
  console.log('[PASS] 4. Global single-write lock, viewport guard, and RPC snapshot/act')

  // 5. Running-mode BG_TAB debounce cancel on quick return vs fire on sustained BG_TAB + tool-error dedup
  manager.setAgentRunning('sessA', true)
  notices.length = 0

  // 5a: Quick return (<120ms debounce) -> ZERO notices
  ext.send({ type: 'tab_visibility', instanceId: instId, tabId: 101, visibility: 'BG_TAB', url: 'https://example.com/app', title: 'Mock App' })
  assert.ok(await waitFor(() => ext.watchEvents.some((w) => w.tabId === 101 && w.active === false)))
  // Must NEVER auto-call activate_tab
  assert.equal(ext.rpcCalls.filter((r) => r.method === 'activate_tab').length, 0, 'must never auto-steal foreground focus')
  // Sidebar must remain open with unavailable placeholder
  const stBg = await manager.getStatus('sessA')
  assert.equal(stBg.sidebar.open, true)
  assert.equal(stBg.sidebar.available, false)
  assert.equal(stBg.sidebar.reason, 'bg_tab')

  await sleep(35)
  ext.send({ type: 'tab_visibility', instanceId: instId, tabId: 101, visibility: 'VISIBLE', url: 'https://example.com/app', title: 'Mock App' })
  await sleep(160)
  assert.equal(notices.length, 0, 'quick BG_TAB -> VISIBLE within debounce must emit 0 notices')

  // 5b: Sustained BG_TAB -> 1 restrained notice
  ext.send({ type: 'tab_visibility', instanceId: instId, tabId: 101, visibility: 'BG_TAB', url: 'https://example.com/app', title: 'Mock App' })
  await sleep(180)
  assert.equal(notices.length, 1, 'sustained BG_TAB must emit 1 debounced notice')
  assert.match(notices[0].text, /后台/)
  assert.match(notices[0].text, /tab_close/)

  // 5c: Virtual placeholder snapshot & tool-error dedup when calling snapshot/act while MINIMIZED during debounce window
  notices.length = 0
  ext.send({ type: 'tab_visibility', instanceId: instId, tabId: 101, visibility: 'VISIBLE', url: 'https://example.com/app', title: 'Mock App' })
  await sleep(30)
  ext.send({ type: 'tab_visibility', instanceId: instId, tabId: 101, visibility: 'MINIMIZED', url: 'https://example.com/app', title: 'Mock App' })
  await sleep(25)
  const minSnap = await manager.snapshot('sessA', {})
  assert.equal(minSnap.placeholder, true)
  assert.equal(minSnap.available, false)
  assert.equal(minSnap.errorCode, 'EXTERNAL_WINDOW_MINIMIZED')
  assert.match(minSnap.aiNotice, /browser_act/)
  assert.ok(minSnap.items.some((it) => it.text === '切回前台'))
  assert.ok(minSnap.items.some((it) => it.text === '关闭此标签页'))
  // Clicking an original webpage element while MINIMIZED must still fail
  const minRealAct = await manager.act('sessA', [{ action: 'click', selector: '#ok' }])
  assert.equal(minRealAct.ok, false)
  assert.equal(minRealAct.errorCode, 'EXTERNAL_WINDOW_MINIMIZED')
  // Clicking virtual "切回前台" via browser_act must invoke activate_tab RPC
  const beforeActCount = ext.rpcCalls.filter((r) => r.method === 'activate_tab').length
  const minFocusAct = await manager.act('sessA', [{ action: 'click', selector: 'button[data-dsh-ext-action="focus_foreground"]' }])
  assert.equal(minFocusAct.ok, true)
  assert.equal(minFocusAct.results[0].virtualAction, 'focus_foreground')
  assert.equal(ext.rpcCalls.filter((r) => r.method === 'activate_tab').length, beforeActCount + 1)
  await sleep(180)
  assert.equal(notices.length, 0, 'tool-error dedup must suppress duplicate debounced notice')
  console.log('[PASS] 5. Running-mode debounce cancel, debounce fire, virtual placeholder act, and tool-error dedup')

  // Restore VISIBLE
  ext.send({ type: 'tab_visibility', instanceId: instId, tabId: 101, visibility: 'VISIBLE', url: 'https://example.com/app', title: 'Mock App' })
  await sleep(30)

  // =========================================================================
  // 6. Idle-mode baseline diff: ALL 6 matrix scenarios
  // =========================================================================

  // Scenario 1: Idle VISIBLE -> BG_TAB -> VISIBLE (no URL change) => 0 notices on wake
  notices.length = 0
  manager.setAgentRunning('sessA', false)
  ext.send({ type: 'tab_visibility', instanceId: instId, tabId: 101, visibility: 'BG_TAB', url: 'https://example.com/app', title: 'Mock App' })
  await sleep(25)
  ext.send({ type: 'tab_visibility', instanceId: instId, tabId: 101, visibility: 'VISIBLE', url: 'https://example.com/app', title: 'Mock App' })
  await sleep(25)
  assert.equal(notices.length, 0, 'must never emit during idle')
  manager.setAgentRunning('sessA', true)
  assert.equal(notices.length, 0, 'Scenario 1: VISIBLE->BG_TAB->VISIBLE with same URL must emit 0 notices on wake')
  console.log('[PASS] 6.1 Idle Matrix #1 (VISIBLE -> BG_TAB -> VISIBLE => 0 notices)')

  // Scenario 2: Idle VISIBLE -> BG_TAB (stays BG_TAB) => 1 notice on wake
  notices.length = 0
  manager.setAgentRunning('sessA', false)
  ext.send({ type: 'tab_visibility', instanceId: instId, tabId: 101, visibility: 'BG_TAB', url: 'https://example.com/app', title: 'Mock App' })
  await sleep(25)
  assert.equal(notices.length, 0, 'must never emit during idle')
  manager.setAgentRunning('sessA', true)
  assert.equal(notices.length, 1, 'Scenario 2: VISIBLE->BG_TAB must emit 1 notice on wake')
  assert.match(notices[0].text, /后台/)
  console.log('[PASS] 6.2 Idle Matrix #2 (VISIBLE -> BG_TAB => 1 notice)')

  // Restore VISIBLE
  ext.send({ type: 'tab_visibility', instanceId: instId, tabId: 101, visibility: 'VISIBLE', url: 'https://example.com/app', title: 'Mock App' })
  await sleep(25)

  // Scenario 3: Idle VISIBLE -> URL changed + MINIMIZED -> BG_TAB => 1 chronologically ordered notice
  notices.length = 0
  manager.setAgentRunning('sessA', false)
  ext.send({ type: 'tab_updated', instanceId: instId, tabId: 101, url: 'https://example.com/checkout', title: 'Checkout' })
  await sleep(25)
  ext.send({ type: 'tab_visibility', instanceId: instId, tabId: 101, visibility: 'MINIMIZED', url: 'https://example.com/checkout', title: 'Checkout' })
  await sleep(25)
  ext.send({ type: 'tab_visibility', instanceId: instId, tabId: 101, visibility: 'BG_TAB', url: 'https://example.com/checkout', title: 'Checkout' })
  await sleep(25)
  assert.equal(notices.length, 0, 'must never emit during idle')
  manager.setAgentRunning('sessA', true)
  assert.equal(notices.length, 1, 'Scenario 3: multi-dimension idle change must emit exactly 1 combined notice')
  assert.match(notices[0].text, /checkout/)
  assert.match(notices[0].text, /后台/)
  assert.ok(notices[0].text.indexOf('checkout') < notices[0].text.indexOf('后台'), 'Scenario 3: must be ordered chronologically (URL change before final BG_TAB)')
  console.log('[PASS] 6.3 Idle Matrix #3 (URL + visibility multi-change => 1 chronological notice)')

  // Restore VISIBLE
  ext.send({ type: 'tab_visibility', instanceId: instId, tabId: 101, visibility: 'VISIBLE', url: 'https://example.com/checkout', title: 'Checkout' })
  await sleep(25)

  // Scenario 4: Idle VISIBLE -> extension_disconnected => 1 notice on wake
  notices.length = 0
  manager.setAgentRunning('sessA', false)
  await ext.close()
  assert.ok(await waitFor(() => !relayHub.isInstanceConnected(instId)))
  assert.equal(notices.length, 0, 'must never emit during idle on disconnect')
  manager.setAgentRunning('sessA', true)
  assert.equal(notices.length, 1, 'Scenario 4: idle disconnect must emit 1 notice on wake')
  assert.match(notices[0].text, /断开/)
  console.log('[PASS] 6.4 Idle Matrix #4 (VISIBLE -> extension_disconnected => 1 notice)')

  // Reconnect mock extension for scenarios 5 & 6
  const ext2 = new MockExtensionClient(relayHub, instId)
  await ext2.connect([
    { tabId: 101, windowId: 1, url: 'https://example.com/checkout', title: 'Checkout', active: true, visibility: 'VISIBLE', width: 1440, height: 900 },
    { tabId: 102, windowId: 1, url: 'https://example.com/bg', title: 'Background Tab', active: true, visibility: 'VISIBLE', width: 1440, height: 900 }
  ])
  assert.ok(await waitFor(() => relayHub.isInstanceConnected(instId) && relayHub.getTab(extPageId)))

  // Scenario 5: Idle VISIBLE -> revoked (freezes further recording) => 1 notice on wake, aiControlledPageId === null
  notices.length = 0
  manager.setAgentRunning('sessA', false)
  await manager.revokeControl('sessA', extPageId)
  assert.equal(manager.getState('sessA').aiControlledPageId, null)
  // Subsequent events after revoke must be ignored (frozen)
  ext2.send({ type: 'tab_visibility', instanceId: instId, tabId: 101, visibility: 'BG_TAB', url: 'https://example.com/after-revoke', title: 'After Revoke' })
  await sleep(25)
  assert.equal(notices.length, 0, 'must never emit during idle on revoke')
  manager.setAgentRunning('sessA', true)
  assert.equal(notices.length, 1, 'Scenario 5: idle revoke must emit 1 notice on wake')
  assert.match(notices[0].text, /revoked/)
  assert.ok(!notices[0].text.includes('after-revoke'), 'Scenario 5: events after revoke must be frozen/ignored')
  console.log('[PASS] 6.5 Idle Matrix #5 (VISIBLE -> revoked + freeze => 1 notice)')

  // Lock release check: sessB can now take over extPageId!
  const takeB2 = await manager.manageControl('sessB', 'tab_takeover', { pageId: extPageId })
  assert.equal(takeB2.aiControlledPageId, extPageId, 'sessB must succeed after sessA revoked')
  // tab_close on external tab only closes DSH placeholder, releases lock, never sends close RPC to Chrome
  const closeB = await manager.manageControl('sessB', 'tab_close', { pageId: extPageId })
  assert.equal(closeB.externalClosedPlaceholderOnly, true)
  assert.equal(manager.externalLocks.has(extPageId), false)

  // Scenario 6: Idle VISIBLE -> tab_closed (freezes further recording, clears aiControlledPageId) => 1 notice on wake
  await manager.manageControl('sessA', 'tab_takeover', { pageId: extPageId2 })
  notices.length = 0
  manager.setAgentRunning('sessA', false)
  ext2.send({ type: 'tab_closed', instanceId: instId, tabId: 102 })
  assert.ok(await waitFor(() => manager.getState('sessA').aiControlledPageId === null))
  assert.equal(notices.length, 0, 'must never emit during idle on tab_closed')
  manager.setAgentRunning('sessA', true)
  assert.equal(notices.length, 1, 'Scenario 6: idle tab_closed must emit 1 notice on wake')
  assert.match(notices[0].text, /已关闭/)
  console.log('[PASS] 6.6 Idle Matrix #6 (VISIBLE -> tab_closed + freeze => 1 notice)')

  // Cleanup
  await ext2.close()
  relayHub.dispose()
  await manager.dispose()
  console.log('\nALL EXTERNAL RELAY CHECKS PASSED!')
}

run().catch((err) => {
  console.error('EXTERNAL RELAY CHECK FAILED:', err)
  process.exit(1)
})
