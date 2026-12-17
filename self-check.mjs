import assert from 'node:assert/strict'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BrowserManager } from './browser-manager.js'
import { isLocalOrigin } from './origin-policy.js'

async function run() {
  const tempProfile = join(tmpdir(), `dsh-ai-browser-prof-${Date.now()}`)
  const tempShots = join(tmpdir(), `dsh-ai-browser-shots-${Date.now()}`)
  const mgr = new BrowserManager({
    profileDir: tempProfile,
    shotsDir: tempShots,
    defaultViewportMode: 'follow'
  })

  let framesA = 0
  const cursorsA = []
  const clientA = {
    visible: true,
    send(msg) {
      if (msg.type === 'frame' && msg.data) framesA++
      if (msg.type === 'cursor') cursorsA.push(msg)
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

    console.log('5. Testing multi-sidebar viewport conflict & follow->desktop degradation...')
    await mgr.manageControl('sessionA', 'viewport', { viewport: 'follow' })
    await mgr.setViewportMode('follow', { width: 820, height: 700 })
    assert.equal(mgr.viewport.width, 820)
    // Hidden client's delayed resize must not overwrite the global viewport
    mgr.setClientVisible('sessionB', clientB, false)
    const ignored = await mgr.setViewportMode('follow', { width: 640, height: 520 }, { client: clientB })
    assert.equal(ignored.ignored, 'hidden-client')
    assert.equal(mgr.viewport.width, 820)
    assert.equal(mgr.viewport.height, 700)
    mgr.setClientVisible('sessionB', clientB, true)
    // L1 closes tab -> keep 820x700
    mgr.removeClient('sessionA', clientA)
    await mgr.setSidebarClosed('sessionA', pageIdA1)
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(mgr.viewport.width, 820)
    assert.equal(mgr.viewportMode, 'follow')
    // L2 also closes tab -> mode stays 'follow', effective size degrades to 1440x900 (after 150ms debounce)
    mgr.removeClient('sessionB', clientB)
    await mgr.setSidebarClosed('sessionB', pageIdB1)
    await new Promise((r) => setTimeout(r, 220))
    assert.equal(mgr.viewportMode, 'follow')
    assert.equal(mgr.viewport.width, 1440)
    assert.equal(mgr.viewport.height, 900)
    assert.equal(mgr.getState('sessionA').degradedToDesktop, true)
    // Background subagent auto-open marks sidebarOpen=true -> follow is NOT degraded even before user clicks in
    mgr.notifyAutoOpen('subagent1')
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(mgr.getState('subagent1').degradedToDesktop, false)
    assert.equal(mgr.viewport.width, 820)
    await mgr.setSidebarClosed('subagent1')
    await new Promise((r) => setTimeout(r, 220))
    assert.equal(mgr.getState('sessionA').degradedToDesktop, true)
    // Agent can still switch to mobile while all sidebars are closed, and back to follow
    const mob = await mgr.manageControl('sessionA', 'viewport', { viewport: 'mobile' })
    assert.equal(mob.mode, 'mobile')
    assert.equal(mob.width, 390)
    const fol = await mgr.manageControl('sessionA', 'viewport', { viewport: 'follow' })
    assert.equal(fol.mode, 'follow')
    assert.equal(fol.degradedToDesktop, true)
    assert.equal(fol.width, 1440)
    // Re-open L1 -> restores 820x700
    mgr.addClient('sessionA', null, clientA)
    mgr.setClientVisible('sessionA', clientA, true)
    // 单状态模型：接管权已被上一步关闭 p1 清成 null，browser_open 会另开新页；这里直接指名 clientA 的那一页。
    await mgr.open('sessionA', 'http://starfallmiracle.top:8765/', { pageId: clientA.pageId })
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(mgr.viewport.width, 820)
    assert.equal(mgr.viewport.height, 700)
    console.log('   OK multi-sidebar conflict & follow degradation verified')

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
    mgr.setClientVisible('sessionA', clientA, true)
    console.log('   OK single-state AI control, tab_takeover, IME insertText, CDP error guard & auto browser detection verified (' + resolvedBrowser.source + ')')

    await mgr.open('sessionB', 'about:blank')
    await mgr.closeSession('sessionA')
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
