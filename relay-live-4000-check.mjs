/** 4000 live end-to-end: a mock real-Chrome extension connects to the shared
 *  daemon; its tab must surface in 4000's /ai-browser/extension/info via the
 *  relayHub fed by relay-client. Zero-dependency mini WS client. */
import assert from 'node:assert/strict'
import net from 'node:net'
import crypto from 'node:crypto'
import { RelaySocket } from './relay-ws-server.mjs'
import { relayWsUrl } from './relay-daemon-core.mjs'

const sleep=(ms)=>new Promise(r=>setTimeout(r,ms))
function wsConnect(url,{origin}={}){
  return new Promise((resolve,reject)=>{
    const u=new URL(url);const key=crypto.randomBytes(16).toString('base64');const sock=net.connect(Number(u.port),u.hostname)
    let settled=false
    const fail=(e)=>{if(settled)return;settled=true;clearTimeout(timer);try{sock.destroy()}catch{};reject(e)}
    const timer=setTimeout(()=>fail(new Error('timeout')),4000)
    sock.once('connect',()=>{sock.write([`GET ${u.pathname}${u.search} HTTP/1.1`,`Host: ${u.host}`,'Upgrade: websocket','Connection: Upgrade',`Sec-WebSocket-Key: ${key}`,'Sec-WebSocket-Version: 13',origin?`Origin: ${origin}`:null].filter(Boolean).join('\r\n')+'\r\n\r\n')})
    let buf=Buffer.alloc(0)
    sock.on('data',(c)=>{if(settled)return;buf=Buffer.concat([buf,c]);const idx=buf.indexOf('\r\n\r\n');if(idx<0)return;const head=buf.subarray(0,idx).toString();const rest=buf.subarray(idx+4);settled=true;clearTimeout(timer);const ws=new RelaySocket(sock);if(rest.length)ws._onData(rest);resolve({ws,head})})
    sock.on('error',fail);sock.on('close',()=>{if(!settled)fail(new Error('rejected'))})
  })
}
const received=[]
async function run(){
  const {ws}=await wsConnect(relayWsUrl('relay',{instanceId:'chrome-livetest'}),{origin:'chrome-extension://livetest'})
  ws.on('message',(raw)=>{try{received.push(JSON.parse(String(raw)))}catch{}})
  ws.send(JSON.stringify({type:'hello',instanceId:'chrome-livetest',browserName:'Chrome',version:'0.3.0',tabs:[{tabId:501,windowId:9001,url:'https://live.example',title:'Live',visibility:'VISIBLE',width:1280,height:800}]}))
  await sleep(1500)
  let found=null
  for(let i=0;i<20;i++){
    try{const r=await fetch('http://127.0.0.1:4000/ai-browser/extension/info');const j=await r.json();const b=(j.externalBrowsers||[]).find(x=>x.instanceId==='chrome-livetest');if(b&&b.tabs&&b.tabs.some(t=>t.tabId===501)){found=b;break}}catch{}
    await sleep(500)
  }
  assert.ok(found,'chrome-livetest tab surfaced in 4000 extension info via relay daemon')
  console.log('[PASS] 4000 live: real-Chrome tab routed through daemon into 4000 relayHub')
  console.log('   instance='+found.instanceId+' tabs='+found.tabCount+' firstTab='+JSON.stringify(found.tabs.find(t=>t.tabId===501)&&{tabId:501,visibility:found.tabs.find(t=>t.tabId===501).visibility}))
  ws.close()
  console.log('\n4000 LIVE RELAY CHECK PASSED!')
}
run().catch(e=>{console.error(e);process.exit(1)})