import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { BrowserManager } from './browser-manager.js'

const mgr = new BrowserManager({})
const { executablePath } = await mgr.resolveBrowserLaunch({ allowInstall: false })
const browser = await chromium.launch({ headless: true, executablePath })
try {
  const page = await browser.newPage()
  await page.setContent('<input id="edit" value="A"><div id="box" style="overflow:auto;width:200px;height:120px"><div style="height:600px">inside</div></div><canvas width="120" height="80"></canvas><div style="height:1800px"></div>')
  const cdp = await page.context().newCDPSession(page)
  const src = readFileSync(new URL('./extension-relay/background.js', import.meta.url), 'utf8')
  const rpcSource = src.slice(src.indexOf('async function evalInTab('), src.indexOf('function clearReconnect('))
  let hangWheel = false
  // Exercise the real extension dispatch and Chrome protocol on a private test page.
  const rpc = new Function('cdpSend','ensureAttached','sendWs','instanceId','chrome','sleep',
    rpcSource + '\nreturn execRpcCommand')(
    (_, method, args) => hangWheel && method === 'Input.dispatchMouseEvent' ? new Promise(() => {}) : cdp.send(method, args),
    async () => ({ busyCount: 0, screencastActive: true }), () => {}, 'test',
    { tabs: { get: async () => ({}) } }, ms => new Promise(r => setTimeout(r, ms)))
  const ts = { source: 'external', pageId: 'test' }
  Object.assign(mgr, {
    _getSession: () => ({}), _getAiControlledTabState: () => ts,
    _withAiLock: (_, label, run) => run({aiCursor:{}}),
    _checkExternalActionable: () => ({ ok: true }),
    broadcastSessionStates() {}, broadcastTabState() {}, emitCursor() {}, ensureStarted: async () => page,
    relayHub: { rpc }
  })
  const act = (...steps) => mgr.act('test', steps)
  const scroll = { action: 'scroll', x: 45, y: 60, dy: 125 }
  const r = await act(scroll, { ...scroll, selector: '#box', dy: 1000 }, scroll)
  assert.deepEqual(r.results.map(x => x.movedY), [125, 355, 125])
  assert.equal(await page.evaluate(() => scrollY), 125)
  assert.equal((await act({ ...scroll, selector: '#box' })).results[0].moved, false)
  await page.evaluate(() => window.scrollTo(0, 0))
  const wheel = { ...scroll, y: 185, timeoutMs: 300 }
  hangWheel = true
  const start = Date.now()
  await assert.rejects(act(wheel), /scroll timed out after 300ms/)
  assert.ok(Date.now() - start < 2000)
  hangWheel = false
  assert.equal((await act({ ...scroll, selector: '#box', dy: -20 })).results[0].movedY, -20)
  for (const source of ['external', 'builtin']) {
    ts.source = source
    await page.locator('#edit').fill('A')
    const inserted = await act({ action: 'paste', selector: '#edit', text: '乙' }, { action: 'typeText', value: 'C' })
    assert.deepEqual(inserted.results.map(x => x.action), ['insertText','insertText'])
    assert.equal(await page.locator('#edit').inputValue(), 'A乙C')
    await assert.rejects(act({ action: 'paste' }), /explicit text/)
    await assert.rejects(act({ action: 'paste', selector: 'canvas', text: 'wrong' }), /focus/)
    assert.equal(await page.locator('#edit').inputValue(), 'A乙C')
  }
  console.log('PASS scroll, boundary, timeout recovery, external and built-in insertion')
} finally {
  await browser.close()
}
