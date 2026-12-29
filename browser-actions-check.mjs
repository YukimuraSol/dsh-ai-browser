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
  let failMove = false
  const events = [], cursors = [], debuggers = new Map(), waits = []
  // Exercise the real extension dispatch and Chrome protocol on a private test page.
  const rpc = new Function('cdpSend','ensureAttached','sendWs','instanceId','chrome','sleep',
    rpcSource + '\nreturn execRpcCommand')(
    (_, method, args) => {
      if (method === 'Input.dispatchMouseEvent') {
        events.push(args)
        if (hangWheel && args.type === 'mouseWheel') return new Promise(() => {})
        if (failMove && args.type === 'mouseMoved' && args.buttons) throw new Error('injected CDP failure')
      }
      return cdp.send(method, args)
    },
    async id => {
      if (!debuggers.has(id)) debuggers.set(id, { busyCount: 0, screencastActive: true })
      return debuggers.get(id)
    }, e => cursors.push(e), 'test',
    { tabs: { get: async () => ({}) } }, ms => {
      waits.push(ms)
      return new Promise(r => setTimeout(r, ms))
    })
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
  ts.source = 'external'
  await page.setContent(`<style>body{margin:0}#src,#dst{width:40px;height:40px;position:absolute;top:40px}
    #src{left:20px}#dst{left:220px}input{width:250px;margin:0}</style>
    <input type="range" value="50"><div id="src">start</div><div id="dst">end</div><script>
    window.log = []
    for (const t of ['pointerdown','mousedown','pointermove','mousemove','pointerup','mouseup'])
      document.addEventListener(t,e=>log.push([e.type,e.clientX,e.clientY,e.buttons]))
    document.oncontextmenu = e => e.preventDefault()
    </script>`)
  events.length = 0
  waits.length = 0
  debuggers.get('test').attachedAt = Date.now()
  const drag = { action: 'drag', selector: '#src', toSelector: '#dst', steps: 4 }
  const result = (await act(drag)).results[0]
  assert.equal(waits.length, 1)
  assert.ok(waits[0] > 0 && waits[0] <= 500)
  assert.deepEqual(result.from, { x: 40, y: 60 })
  assert.deepEqual(result.to, { x: 240, y: 60 })
  assert.deepEqual(events.map(e => [e.type, e.x, e.buttons]), [
    ['mouseMoved',40,0], ['mousePressed',40,1], ['mouseMoved',90,1], ['mouseMoved',140,1],
    ['mouseMoved',190,1], ['mouseMoved',240,1], ['mouseReleased',240,0]
  ])
  const trace = await page.evaluate(() => log)
  assert.deepEqual(trace.slice(-2), [['pointerup',240,60,0],['mouseup',240,60,0]])
  for (const type of ['pointermove','mousemove']) {
    assert.deepEqual(trace.filter(e => e[0] === type && e[3] === 1).map(e => e[1]), [90,140,190,240])
  }
  assert.equal(cursors.at(-1).x, 240)
  await act({ action: 'drag', role: 'slider', dx: 70 })
  assert.equal(waits.length, 1, 'subsequent drags on the same attachment need no extra delay')
  assert.ok(Number(await page.locator('input').inputValue()) > 70)
  const down = { action: 'mousedown', x: 40, y: 60, keepPressed: true }
  for (const [button, mask] of [['left',1], ['right',2], ['middle',4]]) {
    events.length = 0
    assert.equal((await act({ ...down, button })).autoReleasedMouse, undefined)
    await act({ action: 'mousemove', dx: 20, steps: 2 }, { action: 'mousemove', toX: 90, toY: 90, steps: 3 })
    await act({ action: 'mouseup', selector: '#dst' })
    assert.deepEqual(events.slice(1,-1).map(e => [e.x,e.y,e.buttons]), [
      [40,60,mask],[50,60,mask],[60,60,mask],[70,70,mask],[80,80,mask],[90,90,mask],[240,60,mask]
    ])
    assert.equal(events.at(-1).button, button)
    assert.equal(events.at(-1).buttons, 0)
  }
  assert.equal((await act({ ...down, keepPressed: false })).autoReleasedMouse, 'left')
  await act({action:'drag', fromX:30, fromY:40, toX:80, toY:90, steps:1})
  assert.equal(events.at(-2).x,80)
  assert.equal(events.at(-3).x,55)
  for (const bad of [{action:'drag',x:40,y:80}, {action:'drag',toSelector:'#dst'},
    {action:'mousemove',x:NaN,y:10}, {action:'mousedown',button:'bad',x:10,y:10},
    {action:'mousemove',selector:'#missing'}, {action:'mousemove',steps:'bad',dy:10}]) {
    const before = events.length
    await assert.rejects(act(bad), /finite|button|not found/)
    assert.equal(events.length, before)
  }
  await act(down)
  await assert.rejects(act({action:'mouseup',button:'middle'}), /already held/)
  assert.equal(events.at(-1).type, 'mouseReleased')
  failMove = true
  await assert.rejects(act(drag), /injected CDP failure/)
  assert.equal(events.at(-1).type, 'mouseReleased')
  failMove = false
  const recovered = await act(down, {action:'mousemove',selector:'#missing', stopOnError:false},
    {action:'hover',selector:'#src'}, {action:'click',selector:'#dst'})
  assert.equal(recovered.autoReleasedMouse,'left')
  assert.deepEqual(recovered.results.map(x=>x.ok),[true,false,true,true])
  assert.equal(events.at(-4).buttons,0)
  await page.setContent(`<label>User<input id="user"></label><input type="password" value="MASK">
    <select aria-label="Mode"><option value="old">A</option><option value="new">Blue</option></select>
    <span hidden id="hidden">Later</span><button aria-labelledby="desc" onclick="out.textContent='hit'">Run</button>
    <span id="desc">Start</span><output id="out">idle</output>
    <script>window.right=0;document.oncontextmenu=e=>{e.preventDefault();window.right++}</script>`)
  for (const source of ['builtin','external']) {
    ts.source = source
    const user = {role:'textbox',name:'User'}
    const button = {role:'button',name:'Start'}
    const select = {role:'combobox',name:'Mode'}
    await page.evaluate(() => { window.right=0;out.textContent='idle';document.querySelector('select').selectedIndex=0 })
    const res = await act(
      {action:'fill',...user,value:'ok29'}, {action:'text',...user},
      {action:'text',selector:'input',all:true},{action:'select',...select,value:'Blue'},
      {action:'text',...select}, {action:'box',...button}, {action:'hover',...button},
      {action:'click',...button,button:'right'}, {action:'click',x:25,y:95,button:'right'},
      {action:'text',selector:'#out'}, {action:'click',...button}, {action:'text',selector:'#out'})
    const a = res.results
    assert.equal(a[1].text,'ok29')
    assert.deepEqual(a[2].texts,['ok29',''])
    assert.deepEqual(a[3].selected,['new'])
    assert.equal(a[4].text,'new')
    assert.ok(a[5].box.width>0)
    assert.equal(await page.evaluate(()=>window.right),2)
    assert.deepEqual([a[9].text,a[11].text],['idle','hit'])
    const wait={action:'wait',selector:'#hidden',timeoutMs:300}
    await act({...wait,state:'attached'},{...wait,state:'hidden'},{...wait,state:'detached',selector:'#gone'},
      {action:'wait',text:'Start',exact:true},{action:'wait',...button})
    await assert.rejects(act(wait),/Timeout|timeout/)
    await assert.rejects(act({...wait,state:'bogus'}),/Invalid wait state/)
    await assert.rejects(act({action:'click',button:'bad',x:1,y:2}),/Invalid mouse button/)
    await page.evaluate(()=>setTimeout(()=>document.querySelector('#hidden').hidden=false,100))
    await act({...wait,state:'visible',timeoutMs:1500})
    await page.evaluate(()=>{document.querySelector('#hidden').hidden=true})
  }
  ts.source = 'external'
  const handle = new Function('cdpSend', rpcSource + '\nreturn handlePageDialog')((_, method, args) => cdp.send(method,args))
  // Keep Playwright from dismissing the dialog before the relay receives the CDP event.
  page.on('dialog', () => {})
  const handled = []
  cdp.on('Page.javascriptDialogOpening', event => handled.push(handle('test',debuggers.get('test'),event)))
  await page.setContent(`<button onclick="document.title=prompt('value')">Ask</button>
    <button onclick="document.title=String(confirm('ok'))">Confirm</button>`)
  await act({action:'dialog',promptText:'answered'})
  await act({action:'click',text:'Ask'})
  assert.equal(await page.title(),'answered')
  await act({action:'dialog',accept:false},{action:'click',text:'Confirm'})
  assert.equal(await page.title(),'false')
  await Promise.all(handled)
  assert.equal(handled.length,2)
  console.log('PASS locator, wait states, form readback, right click and native dialogs')

  console.log('PASS scroll, boundary, timeout recovery, external and built-in insertion, external CDP drag, mouse masks and cleanup')
} finally {
  await browser.close()
}
