import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BrowserManager } from './browser-manager.js'
import { isLocalOrigin } from './origin-policy.js'

function parseJpegDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    throw new Error('Not a valid JPEG buffer')
  }
  let offset = 2
  while (offset + 4 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset++
      continue
    }
    while (offset < buf.length && buf[offset] === 0xff) offset++
    if (offset >= buf.length) break
    const marker = buf[offset++]
    if (marker === 0xd8 || marker === 0xd9) continue
    if (offset + 2 > buf.length) break
    const len = buf.readUInt16BE(offset)
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (offset + 7 > buf.length) break
      const height = buf.readUInt16BE(offset + 3)
      const width = buf.readUInt16BE(offset + 5)
      return { width, height }
    }
    offset += len
  }
  throw new Error('JPEG SOF marker not found')
}

async function run() {
  const tempProfile = join(tmpdir(), `dsh-ai-browser-prof-${Date.now()}`)
  const tempShots = join(tmpdir(), `dsh-ai-browser-shots-${Date.now()}`)
  const mgr = new BrowserManager({
    profileDir: tempProfile,
    shotsDir: tempShots,
    defaultViewportMode: 'follow'
  })

  let framesA = 0
  let latestFrameBufA = null
  const cursorsA = []
  const fileChoosersA = []
  const fileChooserClosedA = []
  const clientA = {
    visible: true,
    send(msg) {
      if (msg.type === 'frame' && msg.data) {
        framesA++
        latestFrameBufA = Buffer.from(msg.data, 'base64')
      }
      if (msg.type === 'cursor') cursorsA.push(msg)
      if (msg.type === 'filechooser') fileChoosersA.push(msg)
      if (msg.type === 'filechooser-closed') fileChooserClosedA.push(msg)
    },
    sendBinary(buf) {
      framesA++
      latestFrameBufA = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
    }
  }
  const clientB = {
    visible: true,
    send() {}
  }

  let autoOpenCount = 0
  let focusTabCount = 0
  let closeTabCount = 0
  const ctrlClient = {
    send(msg) {
      if (msg.type === 'auto-open' && msg.sessionId === 'sessionA') autoOpenCount++
      if (msg.type === 'focus-tab' && msg.sessionId === 'sessionA') focusTabCount++
      if (msg.type === 'close-tab' && msg.sessionId === 'sessionA') closeTabCount++
    }
  }
  mgr.addControlClient(ctrlClient)
  const pageIdA1 = mgr.addClient('sessionA', null, clientA)
  const pageIdB1 = mgr.addClient('sessionB', null, clientB)

  try {
    console.log('0. Testing WebSocket origin policy (Desktop shell vs remote page)...')
    const originCases = [
      [{ host: '127.0.0.1:4000' }, true, 'no Origin (non-browser client)'],
      [{ host: '127.0.0.1:4000', origin: 'http://127.0.0.1:4000' }, true, 'same loopback host'],
      [{ host: '127.0.0.1:4000', origin: 'http://localhost:4000' }, true, 'localhost origin'],
      [{ host: '127.0.0.1:61108', origin: 'app://dsh' }, true, 'Desktop app:// origin on loopback Host'],
      [{ host: '127.0.0.1:61108', origin: 'file://' }, true, 'Desktop file:// origin on loopback Host'],
      [{ host: '127.0.0.1:61108', origin: 'null' }, true, 'Desktop null origin on loopback Host'],
      [{ host: 'evil.example.com', origin: 'app://dsh' }, false, 'app:// origin from a remote Host'],
      [{ host: 'evil.example.com', origin: 'null' }, false, 'null origin from a remote Host'],
      [{ host: '127.0.0.1:4000', origin: 'https://evil.example.com' }, false, 'remote page origin'],
      [{ host: '127.0.0.1:4000', origin: 'not a url' }, false, 'unparsable origin']
    ]
    for (const [headers, want, label] of originCases) {
      assert.equal(isLocalOrigin({ headers }), want, 'origin policy: ' + label)
    }
    console.log('   OK origin policy verified (' + originCases.length + ' cases)')

    console.log('0b. Testing WebSocket base URL resolution (Desktop shell vs plain page)...')
    await import('./ws-url-check.mjs')
    await import('./ws-url-guard.mjs')
    console.log('0c. Testing native sidebar sessionId resolution and unload guards...')
    await import('./session-id-check.mjs')

    console.log('1. Opening live page in sessionA + auto-open push...')
    // 单状态模型（0.2.0）：browser_open 不抢用户已经开着的自由页，只接管它自己这一页；
    // 这里 clientA 绑定的是 pageIdA1，所以显式指名，等价于用户点开的就是 AI 要操作的那一页。
    const openedA = await mgr.open('sessionA', 'http://starfallmiracle.top:8765/', { viewport: 'desktop', pageId: pageIdA1 })
    assert.equal(openedA.viewport.width, 1440)
    assert.equal(openedA.viewport.height, 900)
    assert.equal(autoOpenCount, 1, 'auto-open should be pushed for sessionA')
    console.log('   OK opened sessionA:', openedA.url, 'title:', openedA.title)

    console.log('2. Waiting for CDP screencast frames on sessionA...')
    const t0 = Date.now()
    while (framesA === 0 && Date.now() - t0 < 5000) {
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.ok(framesA > 0, 'Expected at least 1 screencast frame from CDP')
    console.log('   OK screencast frames received:', framesA)

    console.log('3. Testing per-session tab isolation & multi-tab focus/close events...')
    await mgr.open('sessionB', 'about:blank', { pageId: pageIdB1 })
    const stA = await mgr.getStatus('sessionA')
    const stB = await mgr.getStatus('sessionB')
    assert.equal(stA.tabs.length, 1)
    assert.equal(stB.tabs.length, 1)
    assert.ok(stA.tabs[0].url.includes('starfallmiracle.top'))
    assert.equal(stB.tabs[0].url, 'about:blank')
    // Multi-tab: tab_new -> tab_switch -> tab_close
    const newTabSt = await mgr.manageControl('sessionA', 'tab_new')
    assert.equal(newTabSt.tabs.length, 2)
    await mgr.manageControl('sessionA', 'tab_switch', { index: 0 })
    assert.ok(focusTabCount >= 1, 'tab_switch should emit focus-tab')
    await mgr.manageControl('sessionA', 'tab_close', { index: 1 })
    assert.ok(closeTabCount >= 1, 'tab_close should emit close-tab')
    console.log('   OK sessionA/sessionB isolated & multi-tab focus/close verified')

    console.log('4. Taking interactive snapshot (modal-first) & batch PTC act (fast-fail throw) on sessionA...')
    const snap = await mgr.snapshot('sessionA')
    assert.ok(snap.items.length > 0, 'Expected interactive items in snapshot')
    JSON.stringify(snap)
    await mgr.act('sessionA', [{ action: 'click', text: '登录' }])
    const modalSnap = await mgr.snapshot('sessionA', { maxItems: 10 })
    assert.ok(modalSnap.items.some((i) => i.inModal), 'Modal items should be prioritized in snapshot')
    let actThrew = false
    try {
      await mgr.act('sessionA', [{ action: 'click', selector: '#non-existent-btn-xyz', timeoutMs: 600 }])
    } catch (err) {
      actThrew = /browser_act step #0/i.test(err.message)
    }
    assert.ok(actThrew, 'browser_act should throw on failed step when stopOnError !== false')
    const actRes = await mgr.act('sessionA', [
      { action: 'click', selector: '.btn-close, [aria-label="关闭"], #btnSrvCmdPinClose, button:has-text("取消")', stopOnError: false, timeoutMs: 1200 },
      { action: 'wait', ms: 200 },
      { action: 'box', selector: 'body' }
    ])
    assert.equal(actRes.results.length, 3)
    console.log('   OK modal-first snapshot & fast-fail batch act verified')

    console.log('4b. Testing selector+text combo, snapshot(selector/disabled/options), select, hover(xy), text(all), fast-fail disabled & ANSI strip...')
    const testHtml = `<!doctype html><html><body>
      <div id="outside"><button class="btn">Ignored</button></div>
      <div id="panel">
        <button class="btn" onclick="document.getElementById('out').textContent='first'">First</button>
        <button class="btn" onclick="document.getElementById('out').textContent='second'">Second</button>
        <button id="dis-btn" disabled>DisabledBtn</button>
        <select id="sel" onchange="document.getElementById('out').textContent=this.value">
          <option value="opt1">Option One</option>
          <option value="opt2">Option Two</option>
        </select>
        <div id="hover-box" style="width:120px;height:40px;background:#ccc" onmouseenter="document.getElementById('out').textContent='hovered'">HoverTarget</div>
        <div id="split-wrap" style="display:flex;width:400px;height:40px;border:1px solid #999;user-select:none">
          <div id="pane-left" style="width:150px;background:#eef">Left</div>
          <div id="splitter" style="width:10px;background:#666;cursor:col-resize"></div>
          <div id="pane-right" style="flex:1;background:#efe">Right</div>
        </div>
        <div class="item">Alpha</div>
        <div class="item">Beta</div>
        <div id="out">init</div>
      </div>
      <script>
        const sp = document.getElementById('splitter');
        const pl = document.getElementById('pane-left');
        let dragging = false, startX = 0, startW = 150;
        sp.addEventListener('mousedown', (e) => { dragging = true; startX = e.clientX; startW = pl.offsetWidth; });
        window.addEventListener('mousemove', (e) => { if (dragging) pl.style.width = Math.max(40, startW + (e.clientX - startX)) + 'px'; });
        window.addEventListener('mouseup', () => { dragging = false; });
      </script>
    </body></html>`
    await mgr.open('sessionA', 'data:text/html,' + encodeURIComponent(testHtml))
    const scopedSnap = await mgr.snapshot('sessionA', { selector: '#panel' })
    assert.ok(!scopedSnap.items.some((i) => i.text === 'Ignored'), 'Scoped snapshot must exclude outside elements')
    const disItem = scopedSnap.items.find((i) => i.selector === '#dis-btn')
    assert.equal(disItem?.disabled, true, 'Snapshot must mark disabled button')
    const selItem = scopedSnap.items.find((i) => i.selector === '#sel')
    assert.equal(selItem?.options?.length, 2, 'Snapshot must include select options')

    // selector + text combo hits 2nd button, not 1st
    await mgr.act('sessionA', [{ action: 'click', selector: '#panel button.btn', text: 'Second', exact: true }])
    let outRes = await mgr.act('sessionA', [{ action: 'text', selector: '#out' }])
    assert.equal(outRes.results[0].text, 'second')

    // select action by label
    const selRes = await mgr.act('sessionA', [{ action: 'select', selector: '#sel', label: 'Option Two' }])
    assert.deepEqual(selRes.results[0].selected, ['opt2'])

    // hover by x,y coordinates
    const boxRes = await mgr.act('sessionA', [{ action: 'box', selector: '#hover-box' }])
    const hb = boxRes.results[0].box
    await mgr.act('sessionA', [{ action: 'hover', x: hb.x + hb.width / 2, y: hb.y + hb.height / 2 }])
    outRes = await mgr.act('sessionA', [{ action: 'text', selector: '#out' }])
    assert.equal(outRes.results[0].text, 'hovered')

    // drag splitter right by dx=120
    const leftBefore = (await mgr.act('sessionA', [{ action: 'box', selector: '#pane-left' }])).results[0].box.width
    const dragRes = await mgr.act('sessionA', [{ action: 'drag', selector: '#splitter', dx: 120, steps: 10 }])
    assert.equal(dragRes.results[0].ok, true)
    const leftAfterDrag = (await mgr.act('sessionA', [{ action: 'box', selector: '#pane-left' }])).results[0].box.width
    assert.ok(leftAfterDrag >= leftBefore + 100, `Drag should widen #pane-left: ${leftBefore} -> ${leftAfterDrag}`)

    // mousedown -> mousemove -> wait -> mouseup
    const splitMoveRes = await mgr.act('sessionA', [
      { action: 'mousedown', selector: '#splitter' },
      { action: 'mousemove', dx: -60, steps: 6 },
      { action: 'wait', ms: 30 },
      { action: 'mouseup' }
    ])
    assert.equal(splitMoveRes.results.length, 4)
    assert.equal(splitMoveRes.autoReleasedMouse, undefined)
    const leftAfterMove = (await mgr.act('sessionA', [{ action: 'box', selector: '#pane-left' }])).results[0].box.width
    assert.ok(leftAfterMove < leftAfterDrag - 40, `mousedown+mousemove+mouseup should shrink #pane-left: ${leftAfterDrag} -> ${leftAfterMove}`)

    // unclosed mousedown must auto-release on act() exit
    const autoRelRes = await mgr.act('sessionA', [{ action: 'mousedown', selector: '#splitter' }])
    assert.equal(autoRelRes.autoReleasedMouse, 'left', 'Unclosed mousedown must auto-release on act() completion')

    // text all: true (matched & empty)
    const allTexts = await mgr.act('sessionA', [
      { action: 'text', selector: '.item', all: true, maxChars: 2000 },
      { action: 'text', selector: '.nonexistent-cls', all: true }
    ])
    assert.deepEqual(allTexts.results[0].texts, ['Alpha', 'Beta'])
    assert.equal(allTexts.results[0].count, 2)
    assert.deepEqual(allTexts.results[1].texts, [])
    assert.equal(allTexts.results[1].count, 0)

    // disabled click fast-fail (< 600ms even with 3000ms timeoutMs) & no ANSI codes
    const tDis = Date.now()
    let disErr = ''
    try {
      await mgr.act('sessionA', [{ action: 'click', selector: '#dis-btn', timeoutMs: 3000 }])
    } catch (err) {
      disErr = err.message
    }
    assert.ok(/disabled/i.test(disErr), 'Disabled click should fail with disabled error: ' + disErr)
    assert.ok(!/\x1b\[/.test(disErr), 'Error must not contain ANSI escape codes')
    assert.ok(Date.now() - tDis < 1500, 'Disabled click should fast-fail before timeoutMs')
    console.log('   OK P0+P1 act/snapshot improvements verified')

    console.log('5. Testing multi-sidebar viewport conflict & follow size retention...')
    const followSize = { width: 820, height: 700 }
    const assertFollow = (openCount, sessionId = 'sessionA') => {
      const state = mgr.getState(sessionId)
      assert.equal(state.openSidebarCount, openCount)
      assert.equal(state.viewportMode, 'follow')
      assert.deepEqual(state.viewport, followSize)
      assert.equal(state.degradedToDesktop, false)
    }
    await mgr.setViewportMode('follow', followSize)
    assertFollow(2)
    // An additional client's initial measurement must not override an initialized size.
    await mgr.setViewportMode('follow', { width: 640, height: 520 }, { client: clientB, initOnly: true })
    assertFollow(2)
    // Hidden client's delayed resize must not overwrite the global viewport
    mgr.setClientVisible('sessionB', clientB, false)
    const ignored = await mgr.setViewportMode('follow', { width: 640, height: 520 }, { client: clientB })
    assert.equal(ignored.ignored, 'hidden-client')
    assert.equal(ignored.degradedToDesktop, false)
    assertFollow(2)
    mgr.setClientVisible('sessionB', clientB, true)
    // Two windows share one tab. Collapsing one changes the replay default only.
    const mirrorA = { visible: true, send() {} }
    assert.equal(mgr.addClient('sessionA', pageIdA1, mirrorA), pageIdA1)
    const peerEvents = []
    const peerControl = { sessionId: 'sessionA', send: msg => peerEvents.push(msg) }
    mgr.addControlClient(peerControl)
    peerEvents.length = 0
    const closeBefore = closeTabCount
    const originalPage = mgr._getTabState(mgr._getSession('sessionA'), pageIdA1).page
    mgr.setSessionSidebarDefaultOpen('sessionA', false)
    mgr.setClientVisible('sessionA', clientA, false)
    assert.deepEqual(peerEvents, [])
    assert.equal(closeTabCount, closeBefore)
    assert.equal(mirrorA.visible, true)
    const collapsed = await mgr.getStatus('sessionA')
    assert.equal(collapsed.sidebar.visible, true)
    assert.deepEqual(collapsed.sidebar.tabs.map(tab => tab.pageId), [pageIdA1])
    assert.deepEqual(await originalPage.evaluate(() => ({ width: innerWidth, height: innerHeight })), followSize)
    const replay = []
    mgr.replaySessionToControlClient({ send: msg => replay.push(msg) }, 'sessionA')
    assert.deepEqual(replay, [{ type: 'sync-tabs', sessionId: 'sessionA', pageIds: [pageIdA1] }])
    assertFollow(2)

    // Closing the tab from the UI destroys the page and notifies both windows.
    const closeFromUi = { forceClose: true, notifyUi: true }
    await mgr.setSidebarClosed('sessionA', pageIdA1, closeFromUi)
    assert.equal(originalPage.isClosed(), true)
    assert.deepEqual((await mgr.getStatus('sessionA')).sidebar.tabs, [])
    assert.equal(closeTabCount, closeBefore + 1)
    assert.deepEqual(peerEvents, [{ type: 'close-tab', sessionId: 'sessionA', pageId: pageIdA1 }])
    mgr.removeControlClient(peerControl)
    assertFollow(1)
    await mgr.setSidebarClosed('sessionB', pageIdB1, closeFromUi)
    // With no tabs left, viewport describes the manager's setting, not a live page.
    const closed = await mgr.getStatus('sessionB')
    assert.equal(closed.tabCount, 0)
    assert.equal(closed.pageId, null)
    assert.equal(closed.running, false)
    assert.equal(closed.sidebar.open, false)
    assert.deepEqual(closed.sidebar.tabs, [])
    assert.deepEqual(closed.viewport, followSize)
    assert.equal(closed.degradedToDesktop, false)
    assertFollow(0)
    // Catch a regression that reintroduces the previous delayed resize.
    await new Promise((r) => setTimeout(r, 220))
    assertFollow(0)
    // A background tab counts as open even before the user visits it.
    mgr.notifyAutoOpen('subagent1')
    assertFollow(1, 'subagent1')
    await mgr.setSidebarClosed('subagent1')
    assertFollow(0)
    // Explicit presets still work without a sidebar and never replace followSize.
    for (const [viewport, width, height] of [['mobile', 390, 844], ['desktop', 1440, 900], ['follow', 820, 700]]) {
      const result = await mgr.manageControl('sessionA', 'viewport', { viewport })
      assert.equal(result.mode, viewport)
      assert.equal(result.openSidebarCount, 0)
      assert.equal(result.degradedToDesktop, false)
      assert.deepEqual({ width: result.width, height: result.height }, { width, height })
      assert.deepEqual(mgr.getState('sessionA').viewport, { width, height })
    }
    assertFollow(0)
    // A new page inherits the last measured follow size.
    mgr.setSessionSidebarDefaultOpen('sessionA', true)
    mgr.addClient('sessionA', null, clientA)
    assert.notEqual(clientA.pageId, pageIdA1)
    mgr.setClientVisible('sessionA', clientA, true)
    await mgr.open('sessionA', 'http://starfallmiracle.top:8765/', { pageId: clientA.pageId })
    assertFollow(1)
    const reopenedPage = mgr._getTabState(mgr._getSession('sessionA'), clientA.pageId).page
    assert.deepEqual(await reopenedPage.evaluate(() => ({ width: innerWidth, height: innerHeight })), followSize)
    console.log('   OK multi-sidebar conflict & follow size retention verified')

    console.log('6. Testing session-scoped cursor & reasoning gate...')
    cursorsA.length = 0
    mgr.setAgentRunning('sessionB', true)
    mgr.emitReasoning('sessionA') // sessionA is idle -> must not emit
    assert.equal(cursorsA.length, 0)
    mgr.setAgentRunning('sessionA', true)
    mgr.emitReasoning('sessionA')
    assert.equal(cursorsA.length, 1)
    assert.equal(cursorsA[0].mode, 'thinking')
    assert.equal(cursorsA[0].label, 'Thinking...')
    mgr.setAgentRunning('sessionA', false)
    assert.equal(cursorsA[cursorsA.length - 1].visible, false)
    console.log('   OK session-scoped cursor & reasoning gate verified')

    console.log('7. Testing screenshot, tab-level AI control (single-state), idle suspend/resume, and per-session close...')
    const shot = await mgr.screenshot('sessionA')
    assert.ok(existsSync(shot.path))

    // --- 单状态模型（0.2.0）：会话里只有 aiControlledPageId 一个状态位 ---
    const st7 = await mgr.getStatus('sessionA')
    assert.ok(st7.aiControlledPageId, 'the AI-opened tab is the AI-controlled one')
    assert.equal(st7.aiControlledPageId, clientA.pageId, 'aiControlledPageId names that tab')
    assert.equal(st7.aiControlled, true, 'the controlled tab reports aiControlled: true')
    assert.equal(st7.tabs.filter((t) => t.aiControlled).length, 1, 'at most one tab is AI-controlled at a time')

    // 用户点「中断控制」：aiControlledPageId -> null，并回调宿主（通知文案由 index.js 组装）
    const lost = []
    mgr.onControlLost = (info) => lost.push(info)
    const rev = await mgr.revokeControl('sessionA', clientA.pageId)
    assert.equal(rev.revoked, true, 'revoke-control on the controlled tab is accepted')
    assert.equal(mgr.getState('sessionA').aiControlledPageId, null, 'revoke-control clears aiControlledPageId')
    assert.equal(lost.length, 1, 'the host is told exactly once')
    assert.equal(lost[0].reason, 'revoked')
    assert.equal(lost[0].pageId, clientA.pageId)
    assert.equal(lost[0].running, false, 'idle at the time of the revoke')
    assert.ok(lost[0].url.includes('starfallmiracle.top'), 'the callback carries the page url')

    // 没有接管页时：act / snapshot / screenshot 返回清晰指引（不是异常）；browser_open 仍可开新页并接管
    const noCtrlSnap = await mgr.snapshot('sessionA')
    assert.equal(noCtrlSnap.ok, false, 'snapshot without an AI-controlled tab returns a hint, not a throw')
    assert.ok(noCtrlSnap.message.includes('tab_takeover'), 'the hint points at tab_takeover')
    const noCtrlAct = await mgr.act('sessionA', [{ action: 'box', selector: 'body' }])
    assert.equal(noCtrlAct.ok, false, 'act without an AI-controlled tab returns the same hint')
    const noCtrlShot = await mgr.screenshot('sessionA')
    assert.equal(noCtrlShot.ok, false, 'screenshot without an AI-controlled tab returns the same hint')
    await mgr.open('sessionA', 'about:blank')
    const reopened = await mgr.getStatus('sessionA')
    assert.ok(reopened.aiControlledPageId, 'browser_open with no controlled tab opens a page and takes it over')
    assert.notEqual(reopened.aiControlledPageId, clientA.pageId, 'it opens a NEW tab instead of hijacking a user tab')
    assert.equal(reopened.aiControlled, true)

    // 自由页（用户开的页）人直接能输入；接管页上人的输入被挡
    const imeHtml = '<!doctype html><html><body><input id="ime-in" autofocus style="width:200px;height:30px"></body></html>'
    const uiOpenRes = await mgr.open('sessionA', 'data:text/html,' + encodeURIComponent(imeHtml), { fromUi: true, pageId: clientA.pageId })
    assert.ok(uiOpenRes.url.startsWith('data:text/html'), 'UI open (fromUi: true) must succeed')
    await mgr.handleInput('sessionA', clientA.pageId, { kind: 'insertText', text: '你好世界' })
    // AI 接管这个现成标签页：tab_takeover 指向它，不新开页
    const beforeTakeover = await mgr.getStatus('sessionA')
    const idxA = beforeTakeover.tabs.findIndex((t) => t.pageId === clientA.pageId)
    const takeoverSt = await mgr.manageControl('sessionA', 'tab_takeover', { index: idxA })
    assert.equal(takeoverSt.aiControlledPageId, clientA.pageId, 'tab_takeover points AI control at an existing tab')
    assert.equal(takeoverSt.tabs.length, beforeTakeover.tabs.length, 'tab_takeover opens no new tab')
    assert.equal(takeoverSt.tabs.filter((t) => t.aiControlled).length, 1, 'still exactly one AI-controlled tab')
    // 接管页锁住人的输入：这段文字不该落进输入框
    await mgr.handleInput('sessionA', clientA.pageId, { kind: 'insertText', text: 'BLOCKED' })
    const imeVal = await mgr.act('sessionA', [{ action: 'text', selector: '#ime-in' }])
    assert.equal(imeVal.results[0].text, '你好世界', 'IME insertText types into a free page and is blocked while AI controls it')

    const resolvedBrowser = await mgr.resolveBrowserLaunch({ allowInstall: false })
    assert.ok(resolvedBrowser && resolvedBrowser.executablePath && existsSync(resolvedBrowser.executablePath), 'resolveBrowserLaunch must auto-detect a browser')
    // Verify resolveBrowserLaunch does not leak PLAYWRIGHT_BROWSERS_PATH globally
    const beforeEnv = process.env.PLAYWRIGHT_BROWSERS_PATH
    await mgr.resolveBrowserLaunch({ allowInstall: false })
    assert.equal(process.env.PLAYWRIGHT_BROWSERS_PATH, beforeEnv, 'resolveBrowserLaunch must not mutate global PLAYWRIGHT_BROWSERS_PATH')

    // Verify handleInput swallows transient CDP errors without throwing (on a free page)
    await mgr.revokeControl('sessionA', clientA.pageId)
    const tsA = mgr._getTabState(mgr._getSession('sessionA'), clientA.pageId)
    const realCdp = tsA.cdp
    tsA.cdp = { send: async () => { throw new Error('Protocol error (Input.dispatchMouseEvent): Internal error') } }
    await mgr.handleInput('sessionA', clientA.pageId, { kind: 'mouse', eventType: 'mouseMoved', x: 10, y: 10 })
    tsA.cdp = realCdp

    // Idle suspend: !agentRunning && !visible -> suspends page while preserving savedUrl
    mgr.setClientVisible('sessionA', clientA, false)
    await mgr._suspendTab('sessionA', clientA.pageId)
    const suspSt = mgr.getState('sessionA', clientA.pageId)
    assert.equal(suspSt.running, false)
    assert.equal(suspSt.suspended, true)
    assert.ok(suspSt.url.startsWith('data:text/html'), 'suspend keeps the saved url')
    // Resume on demand -> reloads savedUrl
    await mgr.ensureStarted('sessionA', { pageId: clientA.pageId })
    assert.ok((await mgr.getState('sessionA', clientA.pageId)).url.startsWith('data:text/html'), 'resume reloads the saved url')
    console.log('   OK single-state AI control, tab_takeover, IME insertText, CDP error guard & auto browser detection verified (' + resolvedBrowser.source + ')')

    console.log('8. Testing follow-mode HiDPI screencast resolution & quality (dpr=1/q=75 vs dpr=2/q=88)...')
    const sharpHtml = `<!doctype html><html><head><style>
      body{margin:0;padding:20px;font-family:Segoe UI,Arial,sans-serif;background:#fff;color:#111}
      h1{font-size:20px;margin:0 0 12px}
      .grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}
      .card{border:1px solid #333;padding:10px;border-radius:6px;font-size:13px;line-height:1.5}
      .tiny{font-size:11px;color:#333;letter-spacing:0.2px}
    </style></head><body>
      <h1>Follow Mode Clarity Benchmark — 高分屏清晰度验证</h1>
      <div class="grid">
        <div class="card"><b>12px/13px 细体文字测试</b><br><span class="tiny">0123456789 ABCDEFG abcdefg 中文边缘锐利度检查</span></div>
        <div class="card"><b>1px 边框与对比度</b><br><span class="tiny">follow 640x760 DPR=1 vs DPR=2 Quality 75 vs 88</span></div>
      </div>
      <div id="tick" style="margin-top:16px;font-size:12px">frame-0</div>
    </body></html>`
    // Establish the benchmark's CSS size before starting the capture stream.
    mgr.screencastQuality = 75
    await mgr.setViewportMode('follow', { width: 640, height: 760 }, { dpr: 1 })
    await mgr.manageControl('sessionA', 'tab_takeover', { pageId: clientA.pageId })
    await mgr.open('sessionA', 'data:text/html,' + encodeURIComponent(sharpHtml), { pageId: clientA.pageId })
    mgr.setClientVisible('sessionA', clientA, true)
    const waitFreshFrame = async (label) => {
      await new Promise((r) => setTimeout(r, 200))
      latestFrameBufA = null
      const beforeCount = framesA
      const tabPage = mgr._getTabState(mgr._getSession('sessionA'), clientA.pageId).page
      const tStart = Date.now()
      let n = 0
      while (Date.now() - tStart < 5000) {
        n++
        await tabPage.evaluate((txt) => {
          const el = document.getElementById('tick')
          if (el) el.textContent = txt
        }, `${label}-${n}`).catch(() => {})
        await new Promise((r) => setTimeout(r, 150))
        if (framesA >= beforeCount + 2 && latestFrameBufA) return latestFrameBufA
      }
      if (latestFrameBufA) return latestFrameBufA
      throw new Error('Timed out waiting for screencast frame: ' + label)
    }
    // Baseline: dpr=1, quality=75 (old behavior)
    const frameDpr1 = await waitFreshFrame('dpr1-q75')
    const dim1 = parseJpegDimensions(frameDpr1)
    assert.ok(Math.abs(dim1.width - 640) <= 16 && Math.abs(dim1.height - 760) <= 16, `Expected ~640x760 at dpr=1, got ${dim1.width}x${dim1.height}`)

    // Upgraded: dpr=2, quality=88 (new default)
    mgr.screencastQuality = 88
    await mgr.setViewportMode('follow', { width: 640, height: 760 }, { dpr: 2, client: clientA })
    const frameDpr2 = await waitFreshFrame('dpr2-q88')
    const dim2 = parseJpegDimensions(frameDpr2)
    assert.ok(Math.abs(dim2.width - 1280) <= 16 && Math.abs(dim2.height - 1520) <= 16, `Expected ~1280x1520 at dpr=2, got ${dim2.width}x${dim2.height}`)
    assert.ok(frameDpr2.length > frameDpr1.length, `Expected dpr=2/q=88 frame (${frameDpr2.length}B) to carry more detail than dpr=1/q=75 (${frameDpr1.length}B)`)
    // Also persist comparison frames if DSH_AI_BROWSER_SAVE_COMPARE_DIR is set
    if (process.env.DSH_AI_BROWSER_SAVE_COMPARE_DIR) {
      mkdirSync(process.env.DSH_AI_BROWSER_SAVE_COMPARE_DIR, { recursive: true })
      writeFileSync(join(process.env.DSH_AI_BROWSER_SAVE_COMPARE_DIR, 'before-dpr1-q75.jpg'), frameDpr1)
      writeFileSync(join(process.env.DSH_AI_BROWSER_SAVE_COMPARE_DIR, 'after-dpr2-q88.jpg'), frameDpr2)
    }
    console.log(`   OK screencast HiDPI verified: dpr=1/q=75 => ${dim1.width}x${dim1.height} (${frameDpr1.length} B) vs dpr=2/q=88 => ${dim2.width}x${dim2.height} (${frameDpr2.length} B)`)

    console.log('9. Testing HiDPI (dpr=1.5 & dpr=2) coordinate accuracy for AI act & WS human clicks...')
    const coordHtml = `<!doctype html><html><body style="margin:0;padding:0;position:relative;width:640px;height:760px">
      <button id="btn-ai" style="position:absolute;left:220px;top:310px;width:120px;height:44px;border:0;padding:0">AI Target</button>
      <button id="btn-human" style="position:absolute;left:410px;top:520px;width:120px;height:44px;border:0;padding:0">Human Target</button>
      <div id="log"></div>
      <script>
        window.__clicks = [];
        function rec(who, e){ window.__clicks.push({ who, x: Math.round(e.clientX), y: Math.round(e.clientY), dpr: window.devicePixelRatio, iw: window.innerWidth }); }
        document.getElementById('btn-ai').addEventListener('click', (e) => rec('ai', e));
        document.getElementById('btn-human').addEventListener('click', (e) => rec('human', e));
      </script>
    </body></html>`
    for (const testDpr of [1.5, 2]) {
      await mgr.setViewportMode('follow', { width: 640, height: 760 }, { dpr: testDpr, client: clientA })
      await mgr.manageControl('sessionA', 'tab_takeover', { pageId: clientA.pageId })
      await mgr.open('sessionA', 'data:text/html,' + encodeURIComponent(coordHtml), { pageId: clientA.pageId })
      const tabPage = mgr._getTabState(mgr._getSession('sessionA'), clientA.pageId).page
      const envInfo = await tabPage.evaluate(() => ({ dpr: window.devicePixelRatio, iw: window.innerWidth, ih: window.innerHeight }))
      assert.equal(envInfo.dpr, testDpr, `Expected window.devicePixelRatio=${testDpr}`)
      assert.equal(envInfo.iw, 640, 'Expected logical innerWidth=640')

      // AI click by selector and by logical coordinates (center of #btn-ai: 280, 332)
      cursorsA.length = 0
      mgr.setAgentRunning('sessionA', true)
      await mgr.act('sessionA', [
        { action: 'click', selector: '#btn-ai' },
        { action: 'click', x: 280, y: 332 }
      ])
      mgr.setAgentRunning('sessionA', false)
      assert.ok(cursorsA.some((c) => c.visible && Math.abs(c.x - 280) <= 2 && Math.abs(c.y - 332) <= 2), `AI cursor overlay must stay in logical coords at dpr=${testDpr}`)

      // Human click via WS handleInput on free page (center of #btn-human: 470, 542)
      await mgr.revokeControl('sessionA', clientA.pageId)
      await mgr.handleInput('sessionA', clientA.pageId, { kind: 'mouse', eventType: 'mousePressed', x: 470, y: 542, button: 'left', clickCount: 1 })
      await mgr.handleInput('sessionA', clientA.pageId, { kind: 'mouse', eventType: 'mouseReleased', x: 470, y: 542, button: 'left', clickCount: 1 })

      const clicks = await tabPage.evaluate(() => window.__clicks)
      assert.equal(clicks.length, 3, `Expected 3 clicks (2 AI + 1 human) at dpr=${testDpr}, got ${JSON.stringify(clicks)}`)
      assert.equal(clicks[0].who, 'ai')
      assert.ok(Math.abs(clicks[0].x - 280) <= 2 && Math.abs(clicks[0].y - 332) <= 2, `AI selector click offset at dpr=${testDpr}: ${JSON.stringify(clicks[0])}`)
      assert.equal(clicks[1].who, 'ai')
      assert.ok(Math.abs(clicks[1].x - 280) <= 2 && Math.abs(clicks[1].y - 332) <= 2, `AI coord click offset at dpr=${testDpr}: ${JSON.stringify(clicks[1])}`)
      assert.equal(clicks[2].who, 'human')
      assert.ok(Math.abs(clicks[2].x - 470) <= 2 && Math.abs(clicks[2].y - 542) <= 2, `Human WS click offset at dpr=${testDpr}: ${JSON.stringify(clicks[2])}`)
    }
    console.log('   OK HiDPI dpr=1.5 & dpr=2 coordinate mapping verified (error <= 2px for AI & human)')

    console.log('10. Testing file upload (AI direct + indirect filechooser, human WS bridge + cancel + cleanup)...')
    const tempUploadFixtureDir = join(tmpdir(), `dsh-ai-browser-fixture-${Date.now()}`)
    mkdirSync(tempUploadFixtureDir, { recursive: true })
    const file1 = join(tempUploadFixtureDir, 'homework.txt')
    const file2 = join(tempUploadFixtureDir, 'notes.txt')
    writeFileSync(file1, 'hello-homework-2026', 'utf8')
    writeFileSync(file2, 'multi-file-ok', 'utf8')
    try {
      const uploadHtml = `<!doctype html><html><body style="margin:0;padding:16px">
        <input id="direct-file" type="file" />
        <input id="hidden-file" type="file" multiple accept=".txt" style="display:none" />
        <button id="trigger-btn" style="position:absolute;left:40px;top:120px;width:160px;height:40px" onclick="document.getElementById('hidden-file').click()">选择作业文件</button>
        <div id="upload-result">empty</div>
        <script>
          async function report(input) {
            const items = [];
            for (const f of input.files) {
              const txt = await f.text();
              items.push(f.name + ':' + txt);
            }
            document.getElementById('upload-result').textContent = items.join('|') || 'empty';
          }
          document.getElementById('direct-file').addEventListener('change', (e) => report(e.target));
          document.getElementById('hidden-file').addEventListener('change', (e) => report(e.target));
        </script>
      </body></html>`

      await mgr.manageControl('sessionA', 'tab_takeover', { pageId: clientA.pageId })
      await mgr.open('sessionA', 'data:text/html,' + encodeURIComponent(uploadHtml), { pageId: clientA.pageId })

      // 10a. AI direct upload to <input type="file">
      fileChoosersA.length = 0
      const upDirect = await mgr.act('sessionA', [{ action: 'upload', selector: '#direct-file', files: [file1] }])
      assert.equal(upDirect.results[0].ok, true)
      assert.equal(upDirect.results[0].mode, 'direct')
      assert.deepEqual(upDirect.results[0].files, ['homework.txt'])
      await new Promise((r) => setTimeout(r, 80))
      let upOut = await mgr.act('sessionA', [{ action: 'text', selector: '#upload-result' }])
      assert.equal(upOut.results[0].text, 'homework.txt:hello-homework-2026')
      assert.equal(fileChoosersA.length, 0, 'AI direct upload must not trigger UI filechooser')

      // 10b. AI indirect upload via clicking #trigger-btn (hidden <input type="file">)
      const upIndirect = await mgr.act('sessionA', [{ action: 'upload', selector: '#trigger-btn', files: [file1, file2] }])
      assert.equal(upIndirect.results[0].ok, true)
      assert.equal(upIndirect.results[0].mode, 'filechooser')
      assert.deepEqual(upIndirect.results[0].files, ['homework.txt', 'notes.txt'])
      await new Promise((r) => setTimeout(r, 80))
      upOut = await mgr.act('sessionA', [{ action: 'text', selector: '#upload-result' }])
      assert.equal(upOut.results[0].text, 'homework.txt:hello-homework-2026|notes.txt:multi-file-ok')
      assert.equal(fileChoosersA.length, 0, 'AI indirect upload must not leak filechooser prompt to UI')

      // 10c. Missing file fails cleanly without hanging
      let missingErr = ''
      try {
        await mgr.act('sessionA', [{ action: 'upload', selector: '#direct-file', files: [join(tempUploadFixtureDir, 'no-such-file.txt')] }])
      } catch (err) {
        missingErr = err.message
      }
      assert.ok(/File not found for upload/i.test(missingErr), 'Missing upload file should throw clear error: ' + missingErr)

      // 10d. Human click triggers filechooser -> WS broadcast -> resolveFileChooser -> page reads file
      await mgr.revokeControl('sessionA', clientA.pageId)
      fileChoosersA.length = 0
      fileChooserClosedA.length = 0
      await mgr.handleInput('sessionA', clientA.pageId, { kind: 'mouse', eventType: 'mousePressed', x: 120, y: 140, button: 'left', clickCount: 1 })
      await mgr.handleInput('sessionA', clientA.pageId, { kind: 'mouse', eventType: 'mouseReleased', x: 120, y: 140, button: 'left', clickCount: 1 })
      const tFc = Date.now()
      while (fileChoosersA.length === 0 && Date.now() - tFc < 3000) {
        await new Promise((r) => setTimeout(r, 50))
      }
      assert.equal(fileChoosersA.length, 1, 'Human click on upload button should emit filechooser event to client')
      assert.equal(fileChoosersA[0].multiple, true)
      assert.equal(fileChoosersA[0].accept, '.txt')
      const fcReqId = fileChoosersA[0].requestId
      const resolvedFc = await mgr.resolveFileChooser('sessionA', clientA.pageId, fcReqId, [
        { name: 'human-submit.txt', dataBase64: Buffer.from('from-human-sidebar', 'utf8').toString('base64') }
      ])
      assert.equal(resolvedFc.ok, true)
      assert.deepEqual(resolvedFc.files, ['human-submit.txt'])
      assert.ok(fileChooserClosedA.some((m) => m.requestId === fcReqId && m.ok === true), 'filechooser-closed should be sent')
      await new Promise((r) => setTimeout(r, 80))
      const tabPageUpload = mgr._getTabState(mgr._getSession('sessionA'), clientA.pageId).page
      const humanTxt = await tabPageUpload.locator('#upload-result').innerText()
      assert.equal(humanTxt, 'human-submit.txt:from-human-sidebar')
      const trackedTempDirs = Array.from(mgr._getTabState(mgr._getSession('sessionA'), clientA.pageId)._uploadTempDirs)
      assert.ok(trackedTempDirs.length === 1 && existsSync(trackedTempDirs[0]), 'Temp upload dir should exist while tab is open')

      // 10e. Human click triggers filechooser -> cancelFileChooser -> page stays responsive
      fileChoosersA.length = 0
      fileChooserClosedA.length = 0
      await mgr.handleInput('sessionA', clientA.pageId, { kind: 'mouse', eventType: 'mousePressed', x: 120, y: 140, button: 'left', clickCount: 1 })
      await mgr.handleInput('sessionA', clientA.pageId, { kind: 'mouse', eventType: 'mouseReleased', x: 120, y: 140, button: 'left', clickCount: 1 })
      const tFc2 = Date.now()
      while (fileChoosersA.length === 0 && Date.now() - tFc2 < 3000) {
        await new Promise((r) => setTimeout(r, 50))
      }
      assert.equal(fileChoosersA.length, 1)
      const cancelRes = await mgr.cancelFileChooser('sessionA', clientA.pageId, fileChoosersA[0].requestId)
      assert.equal(cancelRes.ok, true)
      assert.equal(cancelRes.cancelled, true)
      assert.ok(fileChooserClosedA.some((m) => m.cancelled === true))
      const stillAlive = await tabPageUpload.evaluate(() => document.getElementById('upload-result').textContent)
      assert.equal(stillAlive, 'human-submit.txt:from-human-sidebar', 'Cancelling filechooser must not hang or corrupt page')

      // Verify temp upload dirs get cleaned up on closeSession
      await mgr.open('sessionB', 'about:blank')
      await mgr.closeSession('sessionA')
      assert.ok(!existsSync(trackedTempDirs[0]), 'Temp upload dir must be cleaned up when session closes')
      console.log('   OK file upload (AI direct/indirect, human WS bridge, cancel & temp cleanup) verified')
    } finally {
      try { rmSync(tempUploadFixtureDir, { recursive: true, force: true }) } catch {}
    }

    assert.ok(mgr.context, 'Chromium should stay alive while sessionB still has a tab')
    assert.equal((await mgr.getStatus('sessionB')).tabs.length, 1)
    await mgr.closeSession('sessionB')
    assert.equal(mgr.context, null, 'Chromium should close once all sessions close')
    console.log('   OK screenshot, takeover lock, and per-session close verified')
  } finally {
    await mgr.dispose()
    try { rmSync(tempProfile, { recursive: true, force: true }) } catch {}
    try { rmSync(tempShots, { recursive: true, force: true }) } catch {}
  }

  console.log('ALL SELF-CHECKS PASSED')
}

run().catch((err) => {
  console.error('SELF-CHECK FAILED:', err)
  process.exit(1)
})
