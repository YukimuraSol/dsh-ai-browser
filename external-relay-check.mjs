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
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { isLocalOrigin } from './origin-policy.js'
import { ExternalRelayHub, makeExternalPageId } from './external-relay-hub.js'
import { BrowserManager } from './browser-manager.js'
import { UiBlockCaptureBridge } from './ui-block-capture-bridge.js'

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
          if (this.emitRealtimeCursorOnAct) {
            this.send({
              type: 'ai-cursor',
              instanceId: this.instanceId,
              tabId: msg.tabId || (msg.params && msg.params.tabId) || 101,
              x: 333,
              y: 222,
              action: 'click',
              label: 'browser_act · 点击 实时',
              ripple: true
            })
          }
          this.send({
            type: 'rpc_result',
            instanceId: this.instanceId,
            id: msg.id,
            ok: true,
            result: { ok: true, results: [{ index: 0, action: 'click', ok: true, x: 420, y: 310, matched: '<button#ok>' }], url: 'https://example.com/app', title: 'Mock App' }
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

  // A real tab may go quiet before the final screencast frame. Reuse the
  // relay's forceFrame on watch, once per burst, without starting a poll.
  const pushFrame = () => ext.send({ type: 'frame', instanceId: instId, tabId: 101, data: 'AA==' })
  const watchCount = () => ext.watchEvents.filter(w => w.tabId === 101 && w.active).length
  const beforeBurst = watchCount()
  for (let i = 0; i < 6; i++) pushFrame()
  assert.ok(await waitFor(() => watchCount() === beforeBurst + 1))
  pushFrame()
  await sleep(550)
  assert.equal(watchCount(), beforeBurst + 1, 'a single capture must not trigger a refresh loop')
  for (let i = 0; i < 6; i++) pushFrame()
  manager.setClientVisible('sessA', fakeClientA, false)
  await sleep(550)
  assert.equal(watchCount(), beforeBurst + 1, 'hidden clients must not cause a capture')
  manager.setClientVisible('sessA', fakeClientA, true)
  assert.ok(await waitFor(() => watchCount() === beforeBurst + 2))
  console.log('[PASS] 4b. External burst tail refresh and visibility guard')

  // 5. Running-mode BG_TAB debounce cancel on quick return vs fire on sustained BG_TAB + tool-error dedup
  manager.setAgentRunning('sessA', true)
  notices.length = 0

  // 5a: Quick return (<120ms debounce) -> ZERO notices
  ext.send({ type: 'tab_visibility', instanceId: instId, tabId: 101, visibility: 'BG_TAB', url: 'https://example.com/app', title: 'Mock App' })
  assert.ok(await waitFor(() => ext.watchEvents.at(-1)?.tabId === 101 && ext.watchEvents.at(-1).active === false))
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

  // 7. External AI Virtual Cursor (AI-only; strictly NO cursor on handleInput or fromUi: true)
  const extPageId3 = makeExternalPageId(instId, 101)
  ext2.send({ type: 'tab_visibility', instanceId: instId, tabId: 101, visibility: 'VISIBLE', url: 'https://example.com/checkout', title: 'Checkout' })
  await sleep(25)
  await manager.manageControl('sessA', 'tab_takeover', { pageId: extPageId3 })
  manager.setAgentRunning('sessA', true)
  const cursorEvents = []
  const fakeClient = {
    send(payload) {
      const msg = typeof payload === 'string' ? JSON.parse(payload) : payload
      if (msg && msg.type === 'cursor') cursorEvents.push(msg)
    }
  }
  const sA = manager._getSession('sessA')
  const tsA = manager._getTabState(sA, extPageId3)
  tsA.clients.add(fakeClient)

  // 7.1 AI _externalNavigate (not fromUi) emits cursor
  cursorEvents.length = 0
  await manager.open('sessA', 'https://example.com/ai-nav', { pageId: extPageId3 })
  assert.ok(cursorEvents.length >= 1, 'AI open on external tab must emit cursor')
  assert.match(cursorEvents[0].label, /browser_open/)

  // 7.2 User UI open (fromUi: true) must NOT emit cursor
  cursorEvents.length = 0
  await manager.open('sessA', 'https://example.com/ui-nav', { pageId: extPageId3, fromUi: true })
  assert.equal(cursorEvents.length, 0, 'fromUi: true open on external tab must NOT emit cursor')

  // 7.3 AI _externalSnapshot emits cursor
  cursorEvents.length = 0
  await manager.snapshot('sessA', { pageId: extPageId3 })
  assert.ok(cursorEvents.length >= 1, 'AI snapshot on external tab must emit cursor')
  assert.match(cursorEvents[0].label, /browser_snapshot/)

  // 7.4 AI _externalAct emits cursor with coordinates & ripple on click
  cursorEvents.length = 0
  await manager.act('sessA', [{ action: 'click', text: 'OK' }], { pageId: extPageId3 })
  assert.ok(cursorEvents.length >= 1, 'AI act click on external tab must emit cursor')
  assert.equal(cursorEvents[0].x, 420)
  assert.equal(cursorEvents[0].y, 310)
  assert.equal(cursorEvents[0].ripple, true)

  // 7.5 Human handleInput must NEVER emit cursor (even if agentRunning is true or false)
  cursorEvents.length = 0
  await manager.handleInput('sessA', { type: 'mouse', event: 'down', x: 100, y: 120, button: 'left' }, extPageId3)
  await manager.handleInput('sessA', { type: 'mouse', event: 'up', x: 100, y: 120, button: 'left' }, extPageId3)
  await manager.handleInput('sessA', { type: 'key', event: 'press', key: 'Enter' }, extPageId3)
  assert.equal(cursorEvents.length, 0, 'human handleInput must NEVER emit virtual cursor')
  tsA.clients.delete(fakeClient)
  console.log('[PASS] 7. External AI Virtual Cursor (AI open/snapshot/act emits cursor; fromUi & handleInput emit 0)')

  // 8. extension-relay/background.js click/hover text-matching priority (interactive > modal > exact > smallest area)
  {
    const __dir = dirname(fileURLToPath(import.meta.url))
    const bgSrc = readFileSync(join(__dir, 'extension-relay', 'background.js'), 'utf8')
    const start = bgSrc.indexOf('function locateInPage(')
    const end = bgSrc.indexOf('async function runLocator(', start)
    assert.ok(start >= 0 && end > start)
    function evalLocatorInMockDom({ step, action = 'click', nodes }) {
      const code = '(' + bgSrc.slice(start, end) + ')(' + JSON.stringify({ ...step, action }) + ')'
      const mockDocument = {
        querySelectorAll(sel) {
          return nodes.filter((n) => sel === '*' || n._matchesAll(sel))
        },
        elementFromPoint(x, y) {
          for (let i = nodes.length - 1; i >= 0; i--) {
            const n = nodes[i]
            const r = n.getBoundingClientRect()
            if (x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height) return n
          }
          return null
        }
      }
      const mockGetComputedStyle = (n) => n._style || { display: 'block', visibility: 'visible', opacity: '1', cursor: 'default' }
      const fn = new Function('document', 'getComputedStyle', `return ${code}`)
      return fn(mockDocument, mockGetComputedStyle)
    }

    function makeNode({ tag, id = '', classes = [], text = '', rect, parent = null, role = null, cursor = 'default', disabled = false }) {
      const node = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        id,
        classList: classes,
        innerText: text,
        textContent: text,
        disabled,
        parentNode: parent,
        _children: [],
        _style: { display: 'block', visibility: 'visible', opacity: '1', cursor },
        getAttribute(name) {
          if (name === 'role') return role
          if (name === 'aria-modal') return classes.includes('el-dialog') ? 'true' : null
          return null
        },
        getBoundingClientRect() { return rect },
        scrollIntoView() {},
        contains(other) {
          let cur = other
          while (cur) {
            if (cur === node) return true
            cur = cur.parentNode
          }
          return false
        },
        matches(selList) {
          return selList.split(',').map((s) => s.trim()).some((s) => {
            if (s === node.tagName.toLowerCase()) return true
            if (s === '[role="button"]' && role === 'button') return true
            if (s === '[role="dialog"]' && role === 'dialog') return true
            if (s === '[aria-modal="true"]' && classes.includes('el-dialog')) return true
            if (s.startsWith('.') && classes.includes(s.slice(1))) return true
            return false
          })
        },
        _matchesAll(selList) { return node.matches(selList) },
        closest(selList) {
          let cur = node
          while (cur) {
            if (cur.matches(selList)) return cur
            cur = cur.parentNode
          }
          return null
        }
      }
      if (parent) parent._children.push(node)
      return node
    }

    // Build modal DOM:
    // - Background button "确认交卷" (80x32)
    // - Modal (.el-dialog) containing:
    //   - Small centered non-interactive title <span class="title">确认交卷</span> (60x20, area 1200)
    //   - Larger interactive button <button class="el-button"> with inner <span>  确认交卷  </span> (160x44, area 7040)
    //   - Another button with multi-space text " 确认  \n 交卷 " for whitespace-collapse exact test
    const bgBtn = makeNode({ tag: 'button', id: 'bg-submit', text: '确认交卷', rect: { left: 20, top: 20, width: 80, height: 32 }, cursor: 'pointer' })
    const modal = makeNode({ tag: 'div', classes: ['el-dialog'], role: 'dialog', text: '确认交卷 确认 交卷', rect: { left: 300, top: 200, width: 420, height: 240 } })
    const modalTitle = makeNode({ tag: 'span', classes: ['title'], text: '确认交卷', rect: { left: 480, top: 220, width: 60, height: 20 }, parent: modal })
    const modalBtn = makeNode({ tag: 'button', classes: ['el-button', 'el-button--primary'], text: '  确认交卷  ', rect: { left: 430, top: 360, width: 160, height: 44 }, parent: modal, cursor: 'pointer' })
    const modalBtnSpan = makeNode({ tag: 'span', text: '  确认交卷  ', rect: { left: 460, top: 372, width: 100, height: 20 }, parent: modalBtn, cursor: 'pointer' })
    const spacedBtn = makeNode({ tag: 'button', id: 'spaced-btn', classes: ['el-button'], text: ' 确认  \n 交卷 ', rect: { left: 310, top: 360, width: 110, height: 44 }, parent: modal, cursor: 'pointer' })
    const allNodes = [bgBtn, modal, modalTitle, modalBtn, modalBtnSpan, spacedBtn]

    // Case 8.1: text="确认交卷" (non-exact) must hit modal <button.el-button.el-button--primary>, NOT small modalTitle <span> and NOT bgBtn
    const res1 = evalLocatorInMockDom({ step: { text: '确认交卷' }, nodes: allNodes })
    assert.equal(res1.matched, '<button.el-button.el-button--primary>', 'must hit modal interactive button over smaller non-interactive modal title and background button')
    assert.equal(res1.x, 510, 'center x must be computed from promoted <button> (430 + 160/2)')
    assert.equal(res1.y, 382, 'center y must be computed from promoted <button> (360 + 44/2)')

    // Case 8.2: whitespace-normalized exact match ("确认 交卷" matches " 确认  \n 交卷 ")
    const res2 = evalLocatorInMockDom({ step: { text: '确认 交卷', exact: true }, nodes: allNodes })
    assert.equal(res2.matched, '<button#spaced-btn.el-button>', 'exact match must normalize whitespace')
    console.log('[PASS] 8. extension-relay text-matching priority (interactive > modal > exact > area + ancestor promotion + normText)')
  }

  // 9. Real-time ai-cursor push during external act (no duplicate post-RPC cursor; ignored when agentRunning=false)
  {
    const rtEvents = []
    const rtClient = {
      send(payload) {
        const msg = typeof payload === 'string' ? JSON.parse(payload) : payload
        if (msg && msg.type === 'cursor') rtEvents.push(msg)
      }
    }
    tsA.clients.add(rtClient)
    ext2.emitRealtimeCursorOnAct = true
    manager.setAgentRunning('sessA', true)
    await manager.act('sessA', [{ action: 'click', text: 'OK' }], { pageId: extPageId3 })
    assert.equal(rtEvents.length, 1, 'real-time ai-cursor must emit once and suppress duplicate post-RPC fallback')
    assert.equal(rtEvents[0].x, 333)
    assert.equal(rtEvents[0].y, 222)
    assert.equal(rtEvents[0].ripple, true)

    // When agentRunning is false, direct ai-cursor event must be ignored
    manager.setAgentRunning('sessA', false)
    rtEvents.length = 0
    ext2.send({ type: 'ai-cursor', instanceId: instId, tabId: 101, x: 50, y: 60, action: 'click', label: 'stale', ripple: true })
    await sleep(25)
    assert.equal(rtEvents.length, 0, 'ai-cursor must be ignored when agentRunning is false')
    ext2.emitRealtimeCursorOnAct = false
    tsA.clients.delete(rtClient)
    console.log('[PASS] 9. Real-time ai-cursor push (single emit, no post-RPC duplicate, gated by agentRunning)')
  }

  // 10. client.js hasUiBlockHook & insertElementTokenIntoComposer fallback (works when __dshPageBlock has no insertElementToken)
  {
    const __dir = dirname(fileURLToPath(import.meta.url))
    const clientSrc = readFileSync(join(__dir, 'client.js'), 'utf8')
    const startIdx = clientSrc.indexOf('function hasUiBlockHook()')
    const endIdx = clientSrc.indexOf('function BrowserIcon(size)')
    assert.ok(startIdx > 0 && endIdx > startIdx, 'must locate hasUiBlockHook/insertElementTokenIntoComposer in client.js')
    const snippet = clientSrc.slice(startIdx, endIdx)

    let setterCalled = false
    let inputDispatched = false
    let focused = false
    let selRange = null
    class FakeTextArea {
      constructor() {
        this._v = 'hello'
        this.selectionStart = 5
        this.selectionEnd = 5
        this.disabled = false
        this.readOnly = false
        this.classList = { contains: () => false }
      }
      get value() { return this._v }
      set value(v) { setterCalled = true; this._v = String(v) }
      getAttribute() { return null }
      closest() { return null }
      getBoundingClientRect() { return { width: 520, height: 64, bottom: 780 } }
      focus() { focused = true }
      setSelectionRange(a, b) { selRange = [a, b]; this.selectionStart = a; this.selectionEnd = b }
      dispatchEvent(ev) { if (ev && ev.type === 'input') inputDispatched = true }
    }
    const ta = new FakeTextArea()
    const mockWin = {
      __dshPageBlock: { version: '0.2.3' }, // no insertElementToken
      HTMLTextAreaElement: FakeTextArea,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' })
    }
    const mockDoc = {
      activeElement: ta,
      querySelectorAll: (s) => (s.includes('textarea') ? [ta] : [])
    }
    const exportsObj = new Function('window', 'document', 'Event', `${snippet}\nreturn { hasUiBlockHook, insertElementTokenIntoComposer }`)(
      mockWin,
      mockDoc,
      class FakeEvent { constructor(t, o) { this.type = t; this.bubbles = !!(o && o.bubbles) } }
    )
    assert.equal(exportsObj.hasUiBlockHook(), true, 'hasUiBlockHook must return true when window.__dshPageBlock exists even without insertElementToken')
    const okFallback = exportsObj.insertElementTokenIntoComposer('element«DOM Path: #ok»', '<button>')
    assert.equal(okFallback, true)
    assert.equal(setterCalled, true, 'must invoke native HTMLTextAreaElement.prototype.value setter')
    assert.equal(inputDispatched, true, 'must dispatch bubbling input event for React')
    assert.equal(focused, true)
    assert.equal(ta.value, 'hello element«DOM Path: #ok» ')
    assert.deepEqual(selRange, [ta.value.length, ta.value.length])

    // When insertElementToken IS provided, prefer it
    let directToken = null
    mockWin.__dshPageBlock.insertElementToken = (t) => { directToken = t }
    assert.equal(exportsObj.insertElementTokenIntoComposer('element«DOM Path: #v2»', '<button>'), true)
    assert.equal(directToken, 'element«DOM Path: #v2»')

    // Regression: client.js must register conversation.input.overlay seat, use slash/input-insert-reference
    // as primary path, and use ClipboardEvent('paste') fallback without calling execCommand('insertText') on multiline contenteditable.
    assert.ok(clientSrc.includes("slotsSvc.inject('conversation.input.overlay'"), 'client.js must inject conversation.input.overlay seat')
    assert.ok(clientSrc.includes("'slash/input-insert-reference'"), 'client.js must emit slash/input-insert-reference')
    assert.ok(clientSrc.includes("new ClipboardEvent('paste'"), 'client.js must use ClipboardEvent paste fallback for contenteditable')
    assert.ok(clientSrc.includes('!isMultiline && typeof document.execCommand'), 'client.js must guard execCommand insertText against multiline tokens')

    // Behavioral test: multiline contenteditable fallback dispatches paste ClipboardEvent and skips execCommand('insertText')
    const multilineToken = 'element«DOM Path: body > div\nPosition: top=10px, left=20px\nHTML Element: <div>hi</div>»'
    let pasteDispatched = false
    let pastedText = ''
    let execCalled = false
    const fakeCe = {
      tagName: 'DIV',
      textContent: '前缀',
      disabled: false,
      readOnly: false,
      classList: { contains: () => false },
      getAttribute: (k) => (k === 'role' ? 'textbox' : k === 'contenteditable' ? 'true' : null),
      closest: () => null,
      getBoundingClientRect: () => ({ width: 520, height: 64, bottom: 780 }),
      focus: () => {},
      contains: () => true,
      dispatchEvent: (ev) => {
        if (ev && ev.type === 'paste') {
          pasteDispatched = true
          pastedText = ev.clipboardData ? ev.clipboardData.getData('text/plain') : ''
          fakeCe.textContent += pastedText
        }
      }
    }
    class FakeDataTransfer {
      constructor() { this._map = new Map() }
      setData(k, v) { this._map.set(k, String(v)) }
      getData(k) { return this._map.get(k) || '' }
    }
    class FakeClipboardEvent {
      constructor(type, init) {
        this.type = type
        this.bubbles = !!(init && init.bubbles)
        this.cancelable = !!(init && init.cancelable)
        this.clipboardData = init && init.clipboardData
        this.defaultPrevented = false
      }
    }
    const mockWinCe = {
      __dshPageBlock: { version: '0.2.3' },
      HTMLTextAreaElement: FakeTextArea,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      getSelection: () => null
    }
    const mockDocCe = {
      activeElement: fakeCe,
      querySelectorAll: () => [fakeCe],
      execCommand: () => { execCalled = true; return true }
    }
    const ceExports = new Function('window', 'document', 'Event', 'ClipboardEvent', 'DataTransfer', `${snippet}\nreturn { insertElementTokenIntoComposer }`)(
      mockWinCe,
      mockDocCe,
      class FakeEvent { constructor(t, o) { this.type = t; this.bubbles = !!(o && o.bubbles) } },
      FakeClipboardEvent,
      FakeDataTransfer
    )
    assert.equal(ceExports.insertElementTokenIntoComposer(multilineToken, '<div>'), true)
    assert.equal(pasteDispatched, true, 'multiline contenteditable fallback must dispatch paste ClipboardEvent')
    assert.equal(execCalled, false, 'multiline contenteditable fallback must NOT call execCommand(insertText)')
    assert.equal(pastedText, ' ' + multilineToken + ' ', 'pasted text must preserve exact multiline order')

    console.log('[PASS] 10. client.js hasUiBlockHook, native slash/input-insert-reference & paste fallback verified')
  }

  // --------------------------------------------------------------------------
  // 11. UiBlockCaptureBridge external-tab discovery, screenshot merge,
  //     hidden-tab tolerance & extension-relay dsh-capture-fetch bridge
  // --------------------------------------------------------------------------
  {
    const dir = dirname(fileURLToPath(import.meta.url))
    const manifest = JSON.parse(readFileSync(join(dir, 'extension-relay', 'manifest.json'), 'utf8'))
    assert.ok(
      Array.isArray(manifest.host_permissions) && manifest.host_permissions.includes('<all_urls>'),
      'extension-relay/manifest.json must include <all_urls> in host_permissions'
    )

    const extPageVisible = makeExternalPageId('inst-cap', 701)
    const extPageHidden = makeExternalPageId('inst-cap', 702)
    const extPageInternal = makeExternalPageId('inst-cap', 703)
    const fakeTabs = new Map([
      [extPageVisible, { pageId: extPageVisible, instanceId: 'inst-cap', tabId: 701, url: 'https://example.com/a', title: 'Page A', visibility: 'VISIBLE' }],
      [extPageHidden, { pageId: extPageHidden, instanceId: 'inst-cap', tabId: 702, url: 'https://example.com/b', title: 'Page B', visibility: 'BACKGROUND' }],
      [extPageInternal, { pageId: extPageInternal, instanceId: 'inst-cap', tabId: 703, url: 'chrome://settings', title: 'Settings', visibility: 'VISIBLE' }]
    ])
    const rpcCalls = []
    const fakeHub = {
      listExternalBrowsers: () => [{
        instanceId: 'inst-cap',
        connected: true,
        tabs: Array.from(fakeTabs.values())
      }],
      getTab: (pid) => fakeTabs.get(pid) || null,
      isInstanceConnected: () => true,
      rpc: async (pid, method, params, timeoutMs) => {
        rpcCalls.push({ pid, method, params, timeoutMs })
        if (pid === extPageVisible) {
          return {
            ok: true,
            files: [{ path: 'index.html', content: '<html></html>', bytes: 13 }],
            report: { bytes: 13, files: [{ path: 'index.html', bytes: 13 }], screenshot: { path: 'reference/viewport.png' } },
            screenshotBase64: Buffer.from('PNGDATA1234').toString('base64'),
            screenshotError: ''
          }
        }
        return {
          ok: true,
          files: [{ path: 'index.html', content: '<html>hidden</html>', bytes: 19 }],
          report: { bytes: 19, files: [{ path: 'index.html', bytes: 19 }], screenshot: { path: 'reference/viewport.png' } },
          screenshotBase64: '',
          screenshotError: 'Page is not visible'
        }
      }
    }
    const fakeManager = {
      listAliveTabs: () => [{
        sessionId: 'sess-built',
        pageId: 'p1',
        url: 'https://builtin.example/',
        title: 'Builtin',
        active: true,
        page: { isClosed: () => false }
      }],
      relayHub: fakeHub
    }
    const bridge = new UiBlockCaptureBridge({ manager: fakeManager, getPort: () => 4000, dshHome: dir })
    bridge._loadExtractorSource = async () => 'globalThis.dshPageCapture = { extract: async () => ({ files: [], report: {} }) };'
    const sentResults = []
    bridge._sendResult = async (_baseUrl, taskId, payload) => { sentResults.push({ taskId, payload }) }

    const rows1 = await bridge._collectAliveTabs()
    const rows2 = await bridge._collectAliveTabs()
    assert.equal(rows1.length, 4, 'must merge 1 built-in + 3 external tabs')
    const visRow = rows1.find((r) => r._item && r._item.pageId === extPageVisible)
    const hidRow = rows1.find((r) => r._item && r._item.pageId === extPageHidden)
    const intRow = rows1.find((r) => r._item && r._item.pageId === extPageInternal)
    assert.ok(visRow && visRow.capturable === true && visRow._item.source === 'external')
    assert.ok(hidRow && hidRow.capturable === true && hidRow._item.visibility === 'BACKGROUND')
    assert.ok(intRow && intRow.capturable === false, 'chrome://settings must be marked non-capturable')
    assert.equal(
      visRow.tabId,
      rows2.find((r) => r._item && r._item.pageId === extPageVisible).tabId,
      'external tabId must remain stable across polls'
    )

    // Execute capture on visible external tab -> merges reference/viewport.png
    await bridge._runTask('http://127.0.0.1:4000', { id: 't-vis', tabId: visRow.tabId }, rows1)
    assert.equal(rpcCalls[0].method, 'uiBlockCapture')
    assert.equal(rpcCalls[0].timeoutMs, 120000)
    const visRes = sentResults[0].payload
    assert.equal(visRes.ok, true)
    assert.equal(visRes.report.hiddenTab, undefined)
    const shotFile = visRes.files.find((f) => f.path === 'reference/viewport.png')
    assert.ok(shotFile && shotFile.base64 === true && shotFile.bytes === 11)
    assert.equal(visRes.report.screenshot.mime, 'image/png')
    assert.equal(visRes.report.screenshot.bytes, 11)
    assert.equal(visRes.report.bytes, 24)

    // Execute capture on hidden external tab with screenshotError -> succeeds with hiddenTab: true & screenshot.error
    await bridge._runTask('http://127.0.0.1:4000', { id: 't-hid', tabId: hidRow.tabId }, rows1)
    const hidRes = sentResults[1].payload
    assert.equal(hidRes.ok, true)
    assert.equal(hidRes.report.hiddenTab, true)
    assert.equal(hidRes.report.screenshot.error, 'Page is not visible')

    // Verify in-page dsh-capture-fetch shim in extension-relay/background.js
    const bgSrc = readFileSync(join(dir, 'extension-relay', 'background.js'), 'utf8')
    assert.ok(bgSrc.includes("method === 'uiBlockCapture'"))
    assert.ok(bgSrc.includes("Runtime.addBinding', { name: '__dshRelayCaptureFetch' }"))
    assert.ok(bgSrc.includes("Runtime.removeBinding', { name: '__dshRelayCaptureFetch' }"))
    const shimStart = bgSrc.indexOf('const hadChrome = typeof globalThis.chrome')
    const shimEnd = bgSrc.indexOf('        let screenshotBase64', shimStart)
    assert.ok(shimStart > 0 && shimEnd > shimStart)
    const shimBody = bgSrc.slice(shimStart, shimEnd).replace(/\}\)\(\)`\)\s*$/, '')

    const origSend = () => 'orig-return'
    const fakeGlobal = {
      chrome: { runtime: { sendMessage: origSend } },
      __dshRelayCaptureFetch: (payloadStr) => {
        const req = JSON.parse(payloadStr)
        queueMicrotask(() => {
          fakeGlobal.__dshRelayCaptureResolve(req.reqId, {
            ok: true,
            base64: 'YWJj',
            mime: 'text/css',
            bytes: 3,
            via: 'background'
          })
        })
      },
      dshPageCapture: {
        extract: async (_doc, o) => {
          const r1 = await fakeGlobal.chrome.runtime.sendMessage({ type: 'dsh-capture-fetch', url: 'https://cdn.example/a.css', maxBytes: 1024 })
          const r2 = await new Promise((resolve) => {
            fakeGlobal.chrome.runtime.sendMessage({ type: 'dsh-capture-fetch', url: 'https://cdn.example/b.css', maxBytes: 1024 }, resolve)
          })
          const passthrough = fakeGlobal.chrome.runtime.sendMessage({ type: 'other-msg' })
          return { files: [{ path: 'a.css', content: r1.base64 }], report: { r1, r2, passthrough, opts: o } }
        }
      }
    }
    const shimFn = new Function('globalThis', 'document', 'opts', `return (async () => {\n${shimBody}\n})()`)
    const shimOut = await shimFn(fakeGlobal, {}, { origin: 'https://example.com' })
    assert.equal(shimOut.report.r1.ok, true)
    assert.equal(shimOut.report.r1.via, 'background')
    assert.equal(shimOut.report.r2.ok, true)
    assert.equal(shimOut.report.passthrough, 'orig-return')
    assert.equal(fakeGlobal.chrome.runtime.sendMessage, origSend, 'chrome.runtime.sendMessage must be restored in finally')
    assert.equal(fakeGlobal.__dshRelayCaptureResolve, undefined, '__dshRelayCaptureResolve must be cleaned up in finally')

    console.log('[PASS] 11. UiBlockCaptureBridge external-tab capture, screenshot merge & dsh-capture-fetch bridge verified')
  }

  // 12. target="builtin" while controlling an external tab must switch cleanly without touching the external tab,
  //     and background.js must restart screencast on chrome.tabs.onAttached.
  {
    const dir = dirname(fileURLToPath(import.meta.url))
    const bgSrc = readFileSync(join(dir, 'extension-relay', 'background.js'), 'utf8')
    assert.ok(bgSrc.includes('function scheduleAttachScreencastRestart(tabId)'), 'background.js must define scheduleAttachScreencastRestart')
    assert.ok(bgSrc.includes('scheduleAttachScreencastRestart(tabId)'), 'onAttached must schedule screencast restart')

    const swSid = 'sess-switch-builtin'
    const extId = makeExternalPageId('chrome-switch', 777)
    const extSw = new MockExtensionClient(relayHub, 'chrome-switch')
    await extSw.connect([
      { tabId: 777, windowId: 1, url: 'https://www.iana.org/help/example-domains', title: 'Example Domains', visibility: 'VISIBLE', width: 1200, height: 800 }
    ])
    await waitFor(() => !!relayHub.getTab(extId))

    const swSession = manager._getSession(swSid)
    const extTs = manager._newTabState(swSession, extId, { source: 'external' })
    extTs.sidebarOpen = true
    manager._acquireExternalLock(extId, swSid)
    swSession.aiControlledPageId = extId

    // Stub ensureStarted so the test runs offline without launching Chromium
    const origEnsureStarted = manager.ensureStarted.bind(manager)
    let ensureCalledPageId = null
    let lastUrl = 'about:blank'
    manager.ensureStarted = async (_sid, o = {}) => {
      ensureCalledPageId = o.pageId
      return {
        goto: async (u) => { lastUrl = u; return { status: () => 200 } },
        url: () => lastUrl,
        title: async () => 'Builtin Example',
        close: async () => {}
      }
    }
    try {
      const res = await manager.open(swSid, 'https://example.com', { target: 'builtin' })
      assert.equal(res.source, 'builtin', 'target=builtin must return source="builtin"')
      assert.ok(res.pageId && !res.pageId.startsWith('ext:'), `target=builtin must allocate builtin pageId, got ${res.pageId}`)
      assert.equal(ensureCalledPageId, res.pageId, 'ensureStarted must receive builtin pageId, not ext:...')
      assert.equal(swSession.aiControlledPageId, res.pageId, 'session aiControlledPageId must switch to builtin page')
      assert.equal(manager.externalLocks.has(extId), false, 'old external lock must be released on switch to builtin')
      assert.ok(relayHub.getTab(extId), 'external tab in real browser must remain intact')
      const extTabAfter = manager._getTabState(swSession, extId)
      assert.equal(extTabAfter.source, 'external', 'external tab state must remain source=external')
    } finally {
      manager.ensureStarted = origEnsureStarted
      await extSw.close()
    }
    console.log('[PASS] 12. target="builtin" switch from external tab + onAttached screencast restart verified')
  }

  // --------------------------------------------------------------------------
  // 13. replaySessionToControlClient emits replay:true (no focus-tab);
  //     live notifyAutoOpen/notifyFocusTab omit replay; client.js guards replay
  // --------------------------------------------------------------------------
  {
    const rSid = 'sess-replay-guard'
    const rSession = manager._getSession(rSid)
    rSession.sidebarDefaultOpen = true
    const t1 = manager._newTabState(rSession, 'p_r1', { source: 'builtin' })
    const t2 = manager._newTabState(rSession, 'p_r2', { source: 'builtin' })
    t1.sidebarOpen = true
    t2.sidebarOpen = true
    rSession.aiControlledPageId = 'p_r1'

    const replayed = []
    const fakeCtrl = { sessionId: rSid, send: (m) => replayed.push(m) }
    manager.replaySessionToControlClient(fakeCtrl, rSid)
    assert.equal(replayed[0].type, 'sync-tabs', 'first replay event must be sync-tabs')
    const replayOpens = replayed.filter((m) => m.type === 'auto-open')
    const replayFocus = replayed.filter((m) => m.type === 'focus-tab')
    assert.equal(replayOpens.length, 2, 'replay must send auto-open for every open tab')
    assert.equal(replayFocus.length, 0, 'replay must NOT unconditionally send focus-tab')
    for (const ev of replayOpens) {
      assert.equal(ev.replay, true, 'replay auto-open must carry replay: true')
      assert.equal(ev.preferredPageId, 'p_r1', 'replay auto-open must carry preferredPageId')
    }

    const liveEvents = []
    const liveCtrl = { sessionId: rSid, send: (m) => liveEvents.push(m) }
    manager.controlClients.add(liveCtrl)
    try {
      manager.notifyAutoOpen(rSid, 'p_r2')
      manager.notifyFocusTab(rSid, 'p_r2')
    } finally {
      manager.controlClients.delete(liveCtrl)
    }
    const liveOpen = liveEvents.find((m) => m.type === 'auto-open')
    const liveFocus = liveEvents.find((m) => m.type === 'focus-tab')
    assert.ok(liveOpen && !liveOpen.replay, 'live notifyAutoOpen must NOT set replay: true')
    assert.ok(liveFocus && !liveFocus.replay, 'live notifyFocusTab must NOT set replay: true')

    const __dir = dirname(fileURLToPath(import.meta.url))
    const clientSrc = readFileSync(join(__dir, 'client.js'), 'utf8')
    assert.ok(clientSrc.includes('replay: !!msg.replay'), 'client.js must propagate msg.replay onto act')
    assert.ok(clientSrc.includes('if (act.replay)'), 'client.js runAction must branch on act.replay')
    assert.ok(clientSrc.includes('hasNonBrowserOpenTabInSession(act.sessionId)'), 'client.js must guard replay when non-browser tabs exist')
    assert.ok(clientSrc.includes("if (msg.type === 'auto-open' && !msg.replay &&"), 'client.js must not arm autoOpenGraceUntil on replay')
    assert.ok(clientSrc.includes('reveal: !act.replay'), 'client.js betterSidebar fallback must pass reveal: !act.replay')
    console.log('[PASS] 13. Replay vs live separation (replay:true, no replay focus-tab, client non-focus-stealing guards) verified')
  }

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
