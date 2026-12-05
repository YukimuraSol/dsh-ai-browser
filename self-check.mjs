import assert from 'node:assert/strict'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BrowserManager } from './browser-manager.js'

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
  const ctrlClient = {
    send(msg) {
      if (msg.type === 'auto-open' && msg.sessionId === 'sessionA') autoOpenCount++
    }
  }
  mgr.addControlClient(ctrlClient)
  mgr.addClient('sessionA', clientA)
  mgr.addClient('sessionB', clientB)

  try {
    console.log('1. Opening live page in sessionA + auto-open push...')
    const openedA = await mgr.open('sessionA', 'http://starfallmiracle.top:8765/', { viewport: 'desktop' })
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

    console.log('3. Testing per-session tab isolation (sessionA vs sessionB)...')
    await mgr.open('sessionB', 'about:blank')
    const stA = await mgr.getStatus('sessionA')
    const stB = await mgr.getStatus('sessionB')
    assert.equal(stA.tabs.length, 1)
    assert.equal(stB.tabs.length, 1)
    assert.ok(stA.tabs[0].url.includes('starfallmiracle.top'))
    assert.equal(stB.tabs[0].url, 'about:blank')
    console.log('   OK sessionA and sessionB share 1 Chromium with isolated tabs')

    console.log('4. Taking interactive snapshot & batch PTC act on sessionA...')
    const snap = await mgr.snapshot('sessionA')
    assert.ok(snap.items.length > 0, 'Expected interactive items in snapshot')
    JSON.stringify(snap)
    await mgr.act('sessionA', [{ action: 'click', text: '登录' }])
    const actRes = await mgr.act('sessionA', [
      { action: 'click', selector: '.btn-close, [aria-label="关闭"], button:has-text("取消")', stopOnError: false },
      { action: 'wait', ms: 200 },
      { action: 'box', selector: 'body' }
    ])
    assert.equal(actRes.results.length, 3)
    console.log('   OK snapshot & batch act verified')

    console.log('5. Testing multi-sidebar viewport conflict & follow->desktop degradation...')
    await mgr.manageControl('sessionA', 'viewport', { viewport: 'follow' })
    await mgr.setViewportMode('follow', { width: 820, height: 700 })
    assert.equal(mgr.viewport.width, 820)
    // L1 closes tab -> keep 820x700
    mgr.setClientVisible('sessionA', clientA, false)
    mgr.setSidebarClosed('sessionA')
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(mgr.viewport.width, 820)
    assert.equal(mgr.viewportMode, 'follow')
    // L2 also closes tab -> mode stays 'follow', effective size degrades to 1440x900 (after 150ms debounce)
    mgr.setClientVisible('sessionB', clientB, false)
    mgr.setSidebarClosed('sessionB')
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
    mgr.setSidebarClosed('subagent1')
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
    mgr.setClientVisible('sessionA', clientA, true)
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

    console.log('7. Testing screenshot, takeover lock, idle suspend/resume, and per-session close...')
    const shot = await mgr.screenshot('sessionA')
    assert.ok(existsSync(shot.path))
    mgr.setTakeover('sessionA', true)
    let blocked = false
    try { await mgr.snapshot('sessionA') } catch (err) { blocked = /takeover/i.test(err.message) }
    assert.ok(blocked)
    mgr.setTakeover('sessionA', false)

    // Idle suspend: !agentRunning && !visible -> suspends page while preserving savedUrl
    mgr.setClientVisible('sessionA', clientA, false)
    await mgr._suspendSession('sessionA')
    const suspSt = mgr.getState('sessionA')
    assert.equal(suspSt.running, false)
    assert.equal(suspSt.suspended, true)
    assert.ok(suspSt.url.includes('starfallmiracle.top'))
    // Resume on demand -> reloads savedUrl
    await mgr.ensureStarted('sessionA')
    assert.ok((await mgr.getStatus('sessionA')).url.includes('starfallmiracle.top'))
    mgr.setClientVisible('sessionA', clientA, true)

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
