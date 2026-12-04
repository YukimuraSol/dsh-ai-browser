import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmSync, existsSync } from 'node:fs'
import { BrowserManager } from './browser-manager.js'

const tempProfile = join(tmpdir(), 'dsh-ai-browser-check-' + Date.now())
const tempShots = join(tmpdir(), 'dsh-ai-browser-shots-' + Date.now())

async function run() {
  const mgr = new BrowserManager({
    profileDir: tempProfile,
    shotsDir: tempShots,
    defaultViewportMode: 'desktop',
    maxFps: 15
  })

  let frames = 0
  const client = {
    visible: true,
    send(msg) {
      if (msg.type === 'frame' && msg.data) frames++
    }
  }
  mgr.addClient(client)

  try {
    console.log('1. Opening live page at desktop 1440x900...')
    const opened = await mgr.open('http://starfallmiracle.top:8765/', { viewport: 'desktop' })
    assert.equal(opened.viewport.width, 1440)
    assert.equal(opened.viewport.height, 900)
    console.log('   OK opened:', opened.url, 'title:', opened.title)

    console.log('2. Waiting for CDP screencast frames...')
    const t0 = Date.now()
    while (frames === 0 && Date.now() - t0 < 5000) {
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.ok(frames > 0, 'Expected at least 1 CDP screencast frame')
    console.log('   OK screencast frames received:', frames)

    console.log('3. Taking interactive snapshot (and verifying lossless JSON)...')
    const snap = await mgr.snapshot({ maxItems: 50 })
    assert.ok(Array.isArray(snap.items) && snap.items.length > 0, 'Expected visible interactive elements')
    for (const item of snap.items) {
      for (const [k, v] of Object.entries(item)) {
        assert.notEqual(v, undefined, `Snapshot item property "${k}" must not be undefined`)
      }
    }
    console.log('   OK snapshot items:', snap.items.length)

    console.log('3b. Clicking visible "登录" button via text locator (skipping hidden #btnLogin)...')
    const clickLogin = await mgr.act([
      { action: 'click', text: '登录' },
      { action: 'click', selector: '#btnSrvCmdPinClose' }
    ])
    assert.ok(clickLogin.results[0].ok, 'Clicking visible 登录 should succeed fast: ' + JSON.stringify(clickLogin))
    console.log('   OK clicked visible 登录 in', clickLogin.results[0].ms, 'ms')

    console.log('4. Running batch PTC act (click tab + wait + measure box)...')
    const act = await mgr.act([
      { action: 'click', selector: 'a[data-hometab="sandfarm"]' },
      { action: 'wait', ms: 350 },
      { action: 'box', selector: '.sf-card' }
    ])
    assert.equal(act.results.length, 3)
    assert.ok(act.results.every((r) => r.ok), 'All batch steps should succeed: ' + JSON.stringify(act.results))
    assert.ok(act.results[2].box && act.results[2].box.width > 200, 'Expected valid .sf-card boundingBox')
    console.log('   OK batch act:', act.results.map((r) => `${r.action}:${r.ms}ms`).join(', '))

    console.log('5. Switching viewport to mobile 390x844...')
    const vp = await mgr.setViewportMode('mobile')
    assert.equal(vp.width, 390)
    assert.equal(vp.height, 844)
    console.log('   OK mobile viewport:', vp)

    console.log('6. Testing browser_status and browser_control (tabs + viewport fallback)...')
    const st1 = await mgr.getStatus()
    assert.equal(st1.running, true)
    assert.ok(st1.tabs.length >= 1)
    const tabRes = await mgr.manageControl('tab_new')
    assert.equal(tabRes.tabs.length, 2)
    await mgr.manageControl('tab_close', { index: 1 })
    mgr.setClientVisible(client, false)
    const dg = await mgr.manageControl('viewport', { viewport: 'follow' })
    assert.equal(dg.mode, 'desktop')
    assert.equal(dg.downgraded, true)
    const mobHidden = await mgr.manageControl('viewport', { viewport: 'mobile' })
    assert.equal(mobHidden.mode, 'mobile')
    assert.equal(mobHidden.width, 390)
    mgr.setClientVisible(client, true)
    console.log('   OK status, control & sidebar-closed fallback verified')

    console.log('7. Testing screenshot capture...')
    const shot = await mgr.screenshot()
    assert.ok(existsSync(shot.path), 'Screenshot file should exist')
    console.log('   OK screenshot:', shot.path)

    console.log('7. Testing human takeover lock...')
    mgr.setTakeover(true)
    let blocked = false
    try {
      await mgr.snapshot()
    } catch (err) {
      blocked = /takeover/i.test(err.message)
    }
    assert.ok(blocked, 'AI actions should be blocked during human takeover')
    mgr.setTakeover(false)
    console.log('   OK takeover lock verified')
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
