import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { createRequire } from 'node:module'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserManager } from './browser-manager.js'
import { checkPreview, ShotCache } from './screenshot-preview.js'

const { PNG } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle')
const shotsDir = mkdtempSync(join(tmpdir(),'dsh-points-'))
const mgr = new BrowserManager({shotsDir})
const {executablePath} = await mgr.resolveBrowserLaunch({allowInstall:false})
const browser = await chromium.launch({headless:true,executablePath})
const viewport = {width:777,height:451}
const point = { x:333, y:211 }
const image = r => PNG.sync.read(readFileSync(r.path))
const pixel = (im,x,y) => [...im.data.slice((im.width*y+x)*4,(im.width*y+x)*4+3)]
try {
  const page = await browser.newPage({viewport,deviceScaleFactor:1.25})
  await page.setContent('<style>body{margin:0;height:900px;background:#fff}button{position:absolute;left:308px;top:191px;width:50px;height:40px;background:#2878bc;border:0}</style><button></button>')
  await page.evaluate(()=>{window.events=[];for(const k of ['mousemove','click','pointerdown'])document.addEventListener(k,e=>events.push([k,e.clientX,e.clientY]))})
  const cdp = await page.context().newCDPSession(page)
  const src = readFileSync(new URL('./extension-relay/background.js',import.meta.url),'utf8')
  const rpc = new Function('cdpSend','ensureAttached','sendWs','instanceId','chrome','sleep',
    src.slice(src.indexOf('async function evalInTab('),src.indexOf('function clearReconnect('))+';return execRpcCommand')(
    (_,method,params)=>cdp.send(method,params),async()=>({busyCount:0,screencastActive:true}),()=>{},'test',
    {tabs:{get:async()=>({})}},()=>{})
  const session={id:'demo',aiCursor:{}}
  let tab={source:'builtin',pageId:'p1'}
  let calls=0
  Object.assign(mgr,{_getSession:id=>id==='demo'?session:{id},_getAiControlledTabState:()=>tab,
    _withAiLock:(_,label,fn)=>fn(session),ensureStarted:async()=>page,emitCursor:async()=>{},
    _checkExternalActionable:()=>({ok:true}),relayHub:{rpc:(...args)=>{calls++;return rpc(...args)}}})
  const shot=opts=>mgr.screenshot('demo',opts)
  for(const source of ['builtin','external']){
    tab={source,pageId:'p1',extViewport:{width:101,height:101}}
    const original=await shot({})
    const raw=image(original)
    assert.deepEqual(original.viewport,viewport)
    assert.equal(raw.width,original.imageSize.width)
    assert.equal(raw.height,original.imageSize.height)
    console.log(source,original.imageSize)
    if(source==='builtin')assert.ok(raw.width>viewport.width)
    const shotId=original.shotId
    const count=calls
    const grid=await shot({shotId,grid:true,points:[point,{x:0,y:0},{x:776,y:450}]})
    const x=Math.round(point.x*raw.width/viewport.width),y=Math.round(point.y*raw.height/viewport.height)
    assert.equal(grid.gridStep,100)
    assert.deepEqual(pixel(image(grid),x+7,y),[255,99,76])
    assert.deepEqual(pixel(image(grid),x,y),[40,120,188])
    assert.notDeepEqual(pixel(image(grid),Math.round(200*raw.width/777),130),[255,255,255])
    const zoom=await shot({shotId,points:[point],zoom:3})
    assert.equal(zoom.gridStep,20)
    assert.equal(zoom.cssBounds.width,259)
    assert.equal(zoom.shotId,shotId)
    const zx=Math.round((point.x-zoom.cssBounds.x)*raw.width/zoom.cssBounds.width)
    const zy=Math.round((point.y-zoom.cssBounds.y)*raw.height/zoom.cssBounds.height)
    assert.deepEqual(pixel(image(zoom),zx+7,zy),[255,99,76])
    const edge=await shot({shotId,points:[{x:776,y:450}],zoom:4})
    assert.ok(edge.cssBounds.x+edge.cssBounds.width<=777)
    assert.equal(calls,count)
    await page.evaluate(()=>document.body.style.background='#111')
    const replay=await shot({shotId})
    assert.deepEqual(readFileSync(original.path),readFileSync(replay.path))
    assert.notDeepEqual(image(await shot({})).data,raw.data)
    await page.evaluate(()=>document.body.style.background='#fff')
    await assert.rejects(shot({shotId,points:[{x:777,y:0}]}),/outside/)
    await assert.rejects(mgr.screenshot('other',{shotId}),/shotId/)
    if(source==='external'){
      tab.extViewport={width:101,height:101}
      const snapshot=await mgr._externalSnapshot(session,tab)
      assert.equal(snapshot.viewport.width,777)
    }
    tab={...tab}
    await assert.rejects(shot({shotId}),/shotId/)
    console.log(source,original.imageSize,'grid, zoom, edges, original, viewport and isolation OK')
  }
  assert.deepEqual(await page.evaluate(()=>events),[])
  await page.mouse.click(point.x,point.y)
  assert.deepEqual(await page.evaluate(()=>events.at(-1)),['click',333,211])
  for(const opts of [{points:[null]},{points:[{x:1,y:NaN}]},{points:Array(9).fill(point)},{fullPage:true,grid:true},{zoom:3},{zoom:5,points:[point]}])
    assert.throws(()=>checkPreview(opts))
  const cache=new ShotCache()
  const ids=Array.from({length:5},()=>cache.put(session,tab,Buffer.of(0),viewport,''))
  assert.throws(()=>cache.get(session,tab,ids[0]))
  cache.entries.get(ids[1]).until=0
  assert.throws(()=>cache.get(session,tab,ids[1]))
  cache.prune(session)
  assert.equal(cache.entries.size,0)
  console.log('PASS no page input, CSS click, validation, expiry and eviction')
} finally {
  await browser.close()
  rmSync(shotsDir,{recursive:true,force:true})
}