/**
 * dsh-ai-browser — host half.
 *
 * Owns one persistent Playwright/Chromium instance per DSH host, isolates tabs
 * and live streams per sessionId, pushes auto-open events to control clients,
 * forwards manual input via CDP, and binds 6 agent tools to exec.agent.session.id.
 */
import { basename, dirname, join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { WebSocketServer } from 'ws'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createFrameStream } from './frame-stream.js'
import { BrowserManager } from './browser-manager.js'
import { ExternalRelayHub } from './external-relay-hub.js'
import { RelayClient } from './relay-client.js'
import { isLocalOrigin } from './origin-policy.js'
import { UiBlockCaptureBridge } from './ui-block-capture-bridge.js'

export const name = 'dsh-ai-browser'
export const inject = ['tools', 'webServer']

const WS_PATH = '/ai-browser/ws'
const HEALTH_PATH = '/ai-browser/health'
const EXT_INFO_PATH = '/ai-browser/extension/info'
const EXT_REVEAL_PATH = '/ai-browser/extension/reveal'
const EXT_CREATE_TAB_PATH = '/ai-browser/extension/create-tab'
const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url))
const EXTENSION_DIR = join(PACKAGE_DIR, 'extension-relay')

function readExtensionVersion() {
  try {
    const raw = readFileSync(join(EXTENSION_DIR, 'manifest.json'), 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed.version === 'string') return parsed.version
  } catch {}
  return ''
}

function revealDirectory(dir) {
  if (process.platform === 'win32') {
    const child = spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore', windowsHide: false })
    child.unref()
    return
  }
  if (process.platform === 'darwin') {
    const child = spawn('open', [dir], { detached: true, stdio: 'ignore' })
    child.unref()
    return
  }
  const child = spawn('xdg-open', [dir], { detached: true, stdio: 'ignore' })
  child.unref()
}

function resolveDshHome() {
  return process.env.DSH_HOME || process.cwd()
}

function sessionIdOf(agent) {
  if (agent && agent.session && agent.session.id) return String(agent.session.id)
  if (agent && agent.id) return String(agent.id)
  return '__default__'
}

/**
 * 这个 agent 是不是子代理（0.2.0）。与 dsh-cursor-modes 的 subagent-scope 同口径：
 * header.origin === 'subagent' 或 delegationDepth > 0。子代理不接收标签页控制权通知。
 */
function isSubagentAgent(agent) {
  const header = agent && agent.session && agent.session.header
  if (!header) return false
  if (header.origin === 'subagent') return true
  return typeof header.delegationDepth === 'number' && header.delegationDepth > 0
}

/**
 * 标签页控制权被用户收回 / 该页被用户关闭时的上下文通知文案（单状态模型，0.2.0）。
 * 运行中与空闲时各一套措辞：运行中要求立刻停下并汇报，空闲时说明下轮可重新接管。
 */
function controlLostText(info) {
  const title = String(info.title || '').trim()
  const url = String(info.url || '').trim()
  const who = `「${title || url || '未命名页面'}」（${url}）`
  if (info.reason === 'closed') {
    return info.running
      ? `[AI 浏览器状态通知] 你当前接管的标签页${who}已被用户关闭。请停止对该页面的后续操作，不要擅自重新打开，根据当前任务向用户确认下一步。`
      : `[AI 浏览器状态通知] 你上一轮接管的标签页${who}已由用户关闭。如需继续浏览相关内容，请重新使用 browser_open 打开页面。`
  }
  return info.running
    ? `[AI 浏览器状态通知] 你当前接管的标签页${who}已被用户中断控制并收回操作权。请立即暂停对该页面的操作，不要立刻抢回控制权；先向用户说明当前进度，等待用户手动处理完成后再按指示继续。`
    : `[AI 浏览器状态通知] 你上一轮接管的标签页${who}已由用户在空闲期间收回控制权，当前处于用户自由操作状态。如需继续操作该页面，请先确认用户意图，再通过 browser_control(action="tab_takeover") 重新接管并重新获取页面快照。`
}

function corsHeaders(req) {
  const origin = String((req && req.headers && req.headers.origin) || '')
  if (!origin || !isLocalOrigin(req)) return {}
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'x-dsh-ai-browser-reveal, content-type',
    'vary': 'Origin'
  }
}

function writeJson(res, status, data, req) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...(req ? corsHeaders(req) : {})
  })
  res.end(body)
}

export function apply(ctx, config = {}) {
  const dshHome = resolveDshHome()
  /** sessionId -> 主会话 agent 实例；标签页控制权变化时用它把通知注入上下文。 */
  const mainAgents = new Map()
  const relayHub = new ExternalRelayHub()
  // Standalone local Relay Hub Daemon client: the browser extension no longer
  // connects to this DSH port directly. This client bootstraps/reuses the shared
  // loopback daemon and feeds each real Chrome instance into relayHub as a
  // virtual extension socket, so the hub/BrowserManager/sidebar stay unchanged.
  const dshInstanceId = `dsh-${(ctx.webServer && ctx.webServer.port) || 'main'}`
  const relayClient = new RelayClient({
    packageDir: PACKAGE_DIR,
    relayHub,
    dshInstanceId,
    displayName: config.displayName || dshInstanceId,
  })
  relayClient.start().catch(() => {})
  const injectContextNotice = (sessionId, text) => {
    if (!text) return
    try {
      const agent = mainAgents.get(sessionId)
      if (!agent || typeof agent.inject !== 'function') return
      if (isSubagentAgent(agent)) return
      agent.inject(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'dsh-ai-browser', summary: 'AI 浏览器状态通知' }
      }))
    } catch {}
  }
  const manager = new BrowserManager({
    executablePath: config.executablePath,
    playwrightPath: config.playwrightPath,
    profileDir: config.profileDir || join(dshHome, 'ai-browser-profile'),
    shotsDir: config.shotsDir || join(dshHome, 'ai-browser-shots'),
    browsersDir: config.browsersDir || join(dshHome, 'ai-browser-browsers'),
    defaultViewportMode: config.defaultViewportMode || 'follow',
    screencastQuality: config.screencastQuality ?? 88,
    maxFps: config.maxFps ?? 15,
    relayHub,
    // 用户点「中断控制」或关闭 AI 接管的标签页：agent.inject 把状态通知送进上下文。
    // running 时它在最近一步边界被认领；idle 时静默排队，绝不唤醒驱动。
    onControlLost: (info) => {
      injectContextNotice(info.sessionId, controlLostText(info))
    },
    // 外部真实浏览器统一上下文通知（运行中即时/防抖 + 休眠基线 Diff；绝不唤醒空闲会话）。
    onContextNotice: (notice) => {
      if (!notice || !notice.sessionId || !notice.text) return
      injectContextNotice(notice.sessionId, notice.text)
    }
  })

  const captureBridge = new UiBlockCaptureBridge({
    manager,
    getPort: () => ctx.webServer && ctx.webServer.port,
    getAuthUrl: (rawBaseUrl) => {
      try {
        const connection = typeof ctx.get === 'function' ? ctx.get('connection') : ctx.connection
        if (connection && typeof connection.authenticatedUrl === 'function') {
          return connection.authenticatedUrl(rawBaseUrl)
        }
        if (typeof ctx.emit === 'function') {
          const entries = []
          ctx.emit('webserver/entry-url', rawBaseUrl, entries)
          const hit = entries.find((e) => typeof e?.url === 'string' && e.url.length > 0)
          if (hit) return hit.url
        }
      } catch {}
      return rawBaseUrl
    },
    dshHome
  })
  captureBridge.start()

  ctx.effect(() => () => {
    captureBridge.dispose()
    try { relayClient.dispose() } catch {}
    relayHub.dispose()
    manager.dispose().catch(() => {})
  }, 'dsh-ai-browser: dispose browser manager')

  if (typeof ctx.on === 'function') {
    const activeToolsBySession = new Map()
    const streamPhaseBySession = new Map()

    ctx.on('agent/status', ({ agent, status }) => {
      const sid = sessionIdOf(agent)
      // 主会话才缓存：子代理不接收标签页控制权通知。
      if (agent && !isSubagentAgent(agent)) mainAgents.set(sid, agent)
      if (status === 'running') {
        streamPhaseBySession.delete(sid)
        manager.setAgentRunning(sid, true)
      } else if (status === 'idle') {
        activeToolsBySession.delete(sid)
        streamPhaseBySession.delete(sid)
        manager.setAgentRunning(sid, false)
      }
    }, { global: true })

    ctx.on('agent/disposed', ({ agent }) => {
      const sid = sessionIdOf(agent)
      if (mainAgents.get(sid) === agent) mainAgents.delete(sid)
    }, { global: true })

    ctx.on('tools/pre-execute', (exec, next) => {
      const sid = sessionIdOf(exec && exec.agent)
      activeToolsBySession.set(sid, (activeToolsBySession.get(sid) || 0) + 1)
      streamPhaseBySession.delete(sid)
      const toolName = exec && exec.name ? String(exec.name) : ''
      if (toolName && !toolName.startsWith('browser_')) {
        const st = manager.getState(sid)
        if (st.running && st.agentRunning && st.aiControlled) {
          manager.emitCursor(sid, st.viewport.width * 0.5, 90, `调用 ${toolName}`, false, false, 'pointer').catch(() => {})
        }
      }
      return next()
    }, { global: true })

    ctx.on('tools/result', (exec) => {
      const sid = sessionIdOf(exec && exec.agent)
      const cur = activeToolsBySession.get(sid) || 0
      if (cur <= 1) activeToolsBySession.delete(sid)
      else activeToolsBySession.set(sid, cur - 1)
    }, { global: true })

    ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      if (!frame || frame.type !== 'chunk' || !frame.chunk) return
      const sid = sessionIdOf(agent)
      if ((activeToolsBySession.get(sid) || 0) > 0) return
      const st = manager.getState(sid)
      if (!st.running || !st.agentRunning || st.aiBusy || !st.aiControlled) return

      const chunk = frame.chunk
      const ctype = chunk.type
      if (ctype === 'reasoning-delta' || (ctype === 'block-start' && chunk.blockType === 'reasoning')) {
        if (streamPhaseBySession.get(sid) === 'reasoning') return
        streamPhaseBySession.set(sid, 'reasoning')
        manager.emitReasoning(sid)
      } else if (ctype === 'tool-call-delta') {
        const tag = chunk.name ? `准备调用 ${chunk.name}` : '准备调用工具…'
        const key = `tool:${tag}`
        if (streamPhaseBySession.get(sid) === key) return
        streamPhaseBySession.set(sid, key)
        manager.emitCursor(sid, st.viewport.width * 0.5, 90, tag, false, false, 'pointer').catch(() => {})
      } else if (ctype === 'text-delta' || (ctype === 'block-start' && chunk.blockType === 'text')) {
        if (streamPhaseBySession.get(sid) === 'text') return
        streamPhaseBySession.set(sid, 'text')
        manager.emitCursor(sid, st.viewport.width * 0.5, 90, '输出回复…', false, false, 'pointer').catch(() => {})
      }
    }, { global: true })
  }

  // Allow loopback Chrome/Edge/Firefox extension Origins on our anonymous relay WS & health routes
  // before dsh-client-connection's default Origin check rejects chrome-extension:// with 403.
  ctx.on('webserver/authorize', (request, policy) => {
    if (policy !== 'anonymous' || !request || !request.url) return undefined
    const pathname = request.url.pathname || ''
    const isRelayWs = request.transport === 'upgrade' && pathname === WS_PATH && request.url.searchParams.get('role') === 'relay'
    const isExtHealth = pathname === HEALTH_PATH
    if (!isRelayWs && !isExtHealth) return undefined
    const rawOrigin = request.headers && request.headers.origin
    const origin = String(Array.isArray(rawOrigin) ? rawOrigin[0] || '' : rawOrigin || '')
    if (!/^(chrome-extension|edge-extension|moz-extension|extension):\/\//i.test(origin)) return undefined
    return isLocalOrigin(request) ? { kind: 'allow' } : { kind: 'deny', status: 403 }
  }, { prepend: true })

  // Read-only health route (also used by Chrome extension-relay discovery on loopback)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: HEALTH_PATH,
    auth: 'anonymous',
    handler: (req, res) => {
      if (!isLocalOrigin(req)) {
        writeJson(res, 403, { ok: false, error: 'forbidden' })
        return
      }
      let sid = '__default__'
      try {
        const u = new URL(req.url || '/', 'http://127.0.0.1')
        sid = u.searchParams.get('sessionId') || '__default__'
      } catch {}
      const headers = {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...corsHeaders(req)
      }
      res.writeHead(200, headers)
      res.end(JSON.stringify({
        ok: true,
        service: name,
        ...manager.getState(sid),
        controlClientsCount: manager.controlClients.size,
        captureBridge: captureBridge.getStatus()
      }))
    }
  }), 'dsh-ai-browser: health route')

  // Extension install info & live connected external browsers (for Plugin Detail Card + Real Browser sidebar picker)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: EXT_INFO_PATH,
    auth: 'anonymous',
    handler: (req, res) => {
      if (!isLocalOrigin(req)) {
        writeJson(res, 403, { ok: false, error: 'forbidden' })
        return
      }
      if (String(req.method || '').toUpperCase() === 'OPTIONS') {
        res.writeHead(204, { ...corsHeaders(req) })
        res.end()
        return
      }
      const exists = existsSync(EXTENSION_DIR)
      const externalBrowsers = relayHub.listExternalBrowsers()
      const totalTabs = externalBrowsers.reduce((acc, b) => acc + (Array.isArray(b.tabs) ? b.tabs.length : 0), 0)
      writeJson(res, 200, {
        ok: true,
        dir: EXTENSION_DIR,
        exists,
        version: readExtensionVersion(),
        connectedCount: externalBrowsers.length,
        tabCount: totalTabs,
        externalBrowsers
      }, req)
    }
  }), 'dsh-ai-browser: extension info route')

  // Reveal fixed extension-relay folder in OS file manager (never accepts user-supplied path)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: EXT_REVEAL_PATH,
    auth: 'anonymous',
    handler: (req, res) => {
      if (!isLocalOrigin(req)) {
        writeJson(res, 403, { ok: false, error: 'forbidden' })
        return
      }
      const method = String(req.method || '').toUpperCase()
      if (method === 'OPTIONS') {
        res.writeHead(204, { ...corsHeaders(req) })
        res.end()
        return
      }
      if (method !== 'POST') {
        writeJson(res, 405, { ok: false, error: 'method_not_allowed' }, req)
        return
      }
      if (String((req.headers && req.headers['x-dsh-ai-browser-reveal']) || '') !== '1') {
        writeJson(res, 403, { ok: false, error: 'missing_reveal_header' }, req)
        return
      }
      if (!existsSync(EXTENSION_DIR)) {
        writeJson(res, 404, { ok: false, error: 'extension_dir_missing', dir: EXTENSION_DIR }, req)
        return
      }
      try {
        revealDirectory(EXTENSION_DIR)
        writeJson(res, 200, { ok: true, dir: EXTENSION_DIR }, req)
      } catch (e) {
        writeJson(res, 500, { ok: false, error: String((e && e.message) || e) }, req)
      }
    }
  }), 'dsh-ai-browser: extension reveal route')

  // Create a new tab in a connected external browser (used by 0-tab sidebar UI)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: EXT_CREATE_TAB_PATH,
    auth: 'anonymous',
    handler: (req, res) => {
      if (!isLocalOrigin(req)) {
        writeJson(res, 403, { ok: false, error: 'forbidden' })
        return
      }
      const method = String(req.method || '').toUpperCase()
      if (method === 'OPTIONS') {
        res.writeHead(204, { ...corsHeaders(req) })
        res.end()
        return
      }
      if (method !== 'POST') {
        writeJson(res, 405, { ok: false, error: 'method_not_allowed' }, req)
        return
      }
      let raw = ''
      req.on('data', (chunk) => {
        raw += String(chunk || '')
        if (raw.length > 65536) raw = raw.slice(0, 65536)
      })
      req.on('end', async () => {
        let body = {}
        try { body = raw ? JSON.parse(raw) : {} } catch {}
        const url = String(body.url || '').trim()
        const requestedInst = String(body.instanceId || '').trim()
        if (!url) {
          writeJson(res, 400, { ok: false, error: 'url is required' }, req)
          return
        }
        const available = relayHub.listExternalBrowsers()
        const target = requestedInst
          ? available.find((b) => b.instanceId === requestedInst || String(b.browserName || '').toLowerCase().includes(requestedInst.toLowerCase()))
          : available[0]
        if (!target) {
          writeJson(res, 404, { ok: false, error: 'No connected external browser', externalBrowsers: available }, req)
          return
        }
        try {
          const created = await relayHub.createExternalTab(target.instanceId, url, { active: body.active !== false })
          writeJson(res, 200, { ok: true, browserName: target.browserName, ...created }, req)
        } catch (err) {
          writeJson(res, 500, { ok: false, error: String((err && err.message) || err) }, req)
        }
      })
    }
  }), 'dsh-ai-browser: extension create-tab route')

  // Live screencast + input + control WebSocket upgrade
  const wss = new WebSocketServer({ noServer: true })
  ctx.effect(() => () => {
    try { wss.close() } catch {}
  }, 'dsh-ai-browser: close ws server')

  ctx.effect(() => ctx.webServer.registerUpgrade({
    path: WS_PATH,
    auth: (req) => {
      try {
        const u = new URL((req && req.url) || '/', 'http://127.0.0.1')
        const role = u.searchParams.get('role') || 'tab'
        if (role === 'relay') return 'anonymous'
        const pairing = typeof ctx.get === 'function' ? ctx.get('remoteWebUiPairing') : null
        if (pairing && typeof pairing.isPairedDevice === 'function' && pairing.isPairedDevice(req)) {
          return 'anonymous'
        }
      } catch {}
      return 'required'
    },
    handler: (req, socket, head) => {
      if (!isLocalOrigin(req)) {
        socket.destroy()
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        let role = 'tab'
        let sid = '__default__'
        let reqPageId = null
        let frameAck = false
        let forceNewTab = false
        let extInstanceId = ''
        try {
          const u = new URL(req.url || '/', 'http://127.0.0.1')
          role = u.searchParams.get('role') || 'tab'
          sid = u.searchParams.get('sessionId') || '__default__'
          reqPageId = u.searchParams.get('pageId') || null
          frameAck = u.searchParams.get('frameAck') === '1'
          forceNewTab = u.searchParams.get('newTab') === '1'
          extInstanceId = u.searchParams.get('instanceId') || ''
        } catch {}

        if (role === 'relay') {
          // Extensions must connect to the standalone Relay Hub Daemon (fixed
          // loopback port) instead of attaching directly to this DSH instance.
          // The daemon feeds real Chrome tabs into relayHub via relayClient.
          try { ws.close(4004, 'connect to the local relay daemon instead') } catch {}
          return
        }

        const client = {
          visible: true,
          pageId: reqPageId,
          send(obj) {
            if (ws.readyState === 1) ws.send(JSON.stringify(obj))
          }
        }

        if (role === 'control') {
          manager.addControlClient(client)
          ws.on('message', (raw) => {
            let msg
            try { msg = JSON.parse(String(raw)) } catch { return }
            if (!msg) return
            if (msg.type === 'ping') {
              client.send({ type: 'pong', ts: Date.now() })
              return
            }
            if (!msg.sessionId) return
            if (msg.type === 'sidebar-closed') {
              manager.setSidebarClosed(msg.sessionId, msg.pageId || null, { forceClose: true, notifyUi: true }).catch(() => {})
            } else if (msg.type === 'sidebar-visibility') {
              manager.setSessionSidebarDefaultOpen(msg.sessionId, !!msg.open)
              if (msg.open) {
                client.sessionId = String(msg.sessionId)
                manager.replaySessionToControlClient(client, client.sessionId, { forceReplay: true })
              }
            } else if (msg.type === 'control-session') {
              client.sessionId = String(msg.sessionId)
              manager.replaySessionToControlClient(client, client.sessionId, { forceReplay: !!msg.expanded })
            }
          })
          ws.on('close', () => {
            manager.removeControlClient(client)
          })
          return
        }

        const frames = createFrameStream(ws, { maxFps: manager.maxFps, ack: frameAck })
        client.sendBinary = frames.offer
        client.discardFrame = frames.discard
        if (frameAck) client.send({ type: 'frame-ready' })
        const boundPageId = manager.addClient(sid, reqPageId, client, { newTab: forceNewTab })
        client.send({ type: 'state', ...manager.getState(sid, boundPageId) })

        ws.on('message', async (raw) => {
          let msg
          try { msg = JSON.parse(String(raw)) } catch { return }
          try {
            if (msg.type === 'frame-ack') {
              if (frameAck) frames.received(msg.id)
            } else if (msg.type === 'ping') {
              client.send({ type: 'pong', ts: msg.ts })
            } else if (msg.type === 'visibility') {
              manager.setClientVisible(sid, client, !!msg.visible)
              if (msg.visible) client.send({ type: 'state', ...manager.getState(sid, boundPageId) })
            } else if (msg.type === 'start') {
              await manager.ensureStarted(sid, { pageId: boundPageId, fromUi: true })
            } else if (msg.type === 'goto' && msg.url) {
              await manager.open(sid, msg.url, { pageId: boundPageId, fromUi: true })
            } else if (msg.type === 'nav') {
              await manager.navigateNav(sid, boundPageId, msg.action)
            } else if (msg.type === 'set-muted') {
              await manager.setTabMuted(sid, boundPageId, !!msg.muted)
            } else if (msg.type === 'viewport') {
              await manager.setViewportMode(msg.mode, { width: msg.width, height: msg.height }, { initOnly: !!msg.initOnly, dpr: msg.dpr, client })
            } else if (msg.type === 'filechooser-submit') {
              await manager.resolveFileChooser(sid, boundPageId, msg.requestId, msg.files)
            } else if (msg.type === 'filechooser-cancel') {
              await manager.cancelFileChooser(sid, boundPageId, msg.requestId)
            } else if (msg.type === 'revoke-control') {
              // 用户点了「中断控制」：只对当前 AI 接管的那一页生效。
              await manager.revokeControl(sid, boundPageId)
            } else if (msg.type === 'takeover') {
              // 兼容旧客户端：takeover(enabled:false) 等价于 revoke-control。
              // enabled:true（旧的「交还 AI」）在单状态模型里不存在对应动作，忽略。
              if (msg.enabled === false) await manager.revokeControl(sid, boundPageId)
            } else if (msg.type === 'input') {
              await manager.handleInput(sid, boundPageId, msg)
            } else if (msg.type === 'pick') {
              const pickRes = await manager.handlePick(sid, boundPageId, msg)
              if (pickRes) client.send(pickRes)
            } else if (msg.type === 'ext-focus-foreground') {
              const focusRes = await manager.activateExternalTabForeground(sid, boundPageId)
              if (focusRes && focusRes.ok === false) {
                client.send({ type: 'error', message: focusRes.message || '无法将真实浏览器标签页切回前台' })
              }
            } else if (msg.type === 'ext-placeholder-layout') {
              manager.setExternalPlaceholderLayout(sid, boundPageId, msg)
            } else if (msg.type === 'ext-open-tab' && msg.pageId) {
              await manager.openExternalTabInSidebar(sid, String(msg.pageId), { focusForeground: !!msg.focusForeground })
            } else if (msg.type === 'ext-switch-builtin') {
              await manager.manageControl(sid, 'tab_new', {})
            } else if (msg.type === 'close') {
              await manager.setSidebarClosed(sid, boundPageId, { forceClose: true, notifyUi: true })
            } else if (msg.type === 'ext-close-placeholder') {
              await manager.setSidebarClosed(sid, boundPageId, { forceClose: true, notifyUi: true })
            }
          } catch (err) {
            const rawMsg = err && err.message ? err.message : String(err)
            client.send({ type: 'error', message: rawMsg.replace(/\x1b\[[0-9;]*m/g, '') })
          }
        })

        ws.on('close', () => {
          manager.removeClient(sid, client)
        })
      })
    }
  }), 'dsh-ai-browser: screencast WebSocket')

  // --- PTC-friendly Agent Tools (bound per calling agent session) ---

  const cleanJson = (v) => JSON.parse(JSON.stringify(v))
  const jsonOutput = {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {},
      description: 'Structured JSON result from DSH AI browser.'
    },
    render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]
  }
  const renderWithOptionalImage = (_args, value) => {
    if (value && typeof value === 'object' && value.image && value.image.attachmentId) {
      return [
        { type: 'text', text: JSON.stringify(value) },
        { type: 'image', attachment: value.image }
      ]
    }
    return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]
  }
  const jsonWithOptionalImageOutput = {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {},
      description: 'Structured JSON result from DSH AI browser, with optional inline image attachment.'
    },
    render: renderWithOptionalImage
  }
  const snapshotOutput = {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        url: { type: 'string', description: 'Current page URL.' },
        title: { type: 'string', description: 'Current page title.' },
        viewport: {
          type: 'object',
          additionalProperties: true,
          properties: {
            width: { type: 'number' },
            height: { type: 'number' },
            mode: { type: 'string' }
          },
          description: 'CSS viewport size { width, height, mode } in CSS pixels (NOT physical screenshot pixels when DPR > 1).'
        },
        scroll: {
          type: 'object',
          additionalProperties: true,
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
            h: { type: 'number' }
          },
          description: 'Scroll position { x, y, h } in CSS pixels.'
        },
        items: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {
              tag: { type: 'string' },
              selector: { type: 'string' },
              text: { type: 'string' },
              role: { type: 'string' },
              label: { type: 'string' },
              value: { type: 'string' },
              href: { type: 'string' },
              inModal: { type: 'boolean' },
              box: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  x: { type: 'number' },
                  y: { type: 'number' },
                  w: { type: 'number' },
                  h: { type: 'number' }
                }
              }
            }
          },
          description: 'Visible interactive elements (modal/dialog items listed first with inModal:true). Each item has { tag, selector, text, box: { x, y, w, h } } in CSS viewport pixels, plus optional role, label, value, href, disabled, options, inModal.'
        },
        screenshotPath: { type: 'string', description: 'Saved PNG path when includeScreenshot=true.' },
        source: { type: 'string', description: 'Present as "external" on real-browser relay tabs.' }
      },
      description: 'Page snapshot from DSH AI browser. Interactive elements are in items[] (not elements[]), with CSS viewport box coordinates.'
    },
    render: renderWithOptionalImage
  }
  const actOutput = {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean', description: 'Whether all executed steps succeeded.' },
        results: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {}
          },
          description: 'Per-step execution results in order (each with index, action, ok, and action-specific fields such as text, texts, or box).'
        },
        url: { type: 'string', description: 'Page URL after execution.' },
        title: { type: 'string', description: 'Page title after execution.' }
      },
      description: 'Batch execution result from browser_act.'
    },
    render: jsonOutput.render
  }

  async function attachScreenshotImage(exec, filePath) {
    if (!filePath || typeof ctx.get !== 'function') return undefined
    try {
      const attachments = ctx.get('attachments')
      if (!attachments || typeof attachments.saveImage !== 'function') return undefined
      const llm = ctx.get('llm')
      const routed = exec?.agent?.session?.requestHeader?.()?.config
      const provider = routed?.provider ?? exec?.agent?.options?.provider
      const model = routed?.model ?? exec?.agent?.options?.model
      if (llm && provider && model && typeof llm.resolveModelInfo === 'function') {
        const info = await llm.resolveModelInfo(provider, model, exec?.signal).catch(() => null)
        if (info && (!Array.isArray(info.inputModalities) || !info.inputModalities.includes('image'))) {
          return undefined
        }
      }
      const data = await readFile(filePath)
      const ref = await attachments.saveImage({
        data,
        mediaType: 'image/png',
        name: basename(filePath)
      })
      if (!ref || !ref.attachmentId) return undefined
      return {
        attachmentId: ref.attachmentId,
        mediaType: ref.mediaType,
        bytes: ref.bytes,
        width: ref.width,
        height: ref.height,
        ...(ref.name === undefined ? {} : { name: ref.name }),
        ...(ref.originalDimensions === undefined ? {} : { originalDimensions: { ...ref.originalDimensions } })
      }
    } catch {
      return undefined
    }
  }

  ctx.tools.register(defineTool({
    name: 'browser_status',
    description: 'Check DSH AI browser state for this session: returns sidebar status (including unavailable placeholder state when viewing an external tab in BG_TAB/MINIMIZED/RESTRICTED/disconnected/closed), externalBrowsers (each with instanceId, browserName, tabCount, and tabs with visibility), merged tabs (builtin + external ext:<instanceId>:<tabId>), and aiControlledPageId (null = every tab is a free page). Does not launch the built-in browser if closed.',
    timeoutMs: 10000,
    parameters: {},
    output: jsonOutput,
    execute: async (_args, exec) => {
      return cleanJson(await manager.getStatus(sessionIdOf(exec && exec.agent)))
    }
  }))

  ctx.tools.register(defineTool({
    name: 'browser_control',
    description: 'Manage DSH AI browser viewport mode ("follow" | "desktop" | "mobile", builtin tabs only — disabled on external Chrome tabs), manage tabs ("tab_list" | "tab_switch" | "tab_takeover" | "tab_new" | "tab_close"), or close this session\'s sidebar tabs ("close"). Supports both built-in Playwright tabs (source="builtin") and real Chrome extension relay tabs (source="external", pageId="ext:<instanceId>:<tabId>"). At most one session may hold AI control on a given external tab globally (EXTERNAL_TAB_LOCKED if locked by another session). Calling tab_close on an external tab only closes the DSH sidebar tab and releases AI control without closing the user\'s real Chrome tab.',
    timeoutMs: 15000,
    parameters: {
      action: { type: 'string', required: true, description: 'viewport | tab_list | tab_switch | tab_takeover | tab_new | tab_close | close' },
      viewport: { type: 'string', description: 'For action="viewport": "follow" | "desktop" | "mobile".' },
      width: { type: 'number', description: 'Optional custom viewport width (paired with height for action="viewport").' },
      height: { type: 'number', description: 'Optional custom viewport height (paired with width for action="viewport").' },
      index: { type: 'number', description: '0-based tab index for "tab_switch", "tab_takeover" or "tab_close".' },
      pageId: { type: 'string', description: 'Optional tab pageId (from tab_list) for "tab_switch", "tab_takeover" or "tab_close"; takes precedence over index.' }
    },
    output: jsonOutput,
    execute: async (args, exec) => {
      return cleanJson(await manager.manageControl(sessionIdOf(exec && exec.agent), args.action, {
        viewport: args.viewport,
        width: args.width,
        height: args.height,
        index: args.index,
        pageId: args.pageId
      }))
    }
  }))

  ctx.tools.register(defineTool({
    name: 'browser_open',
    description: 'Open or navigate this session\'s AI-controlled tab to a URL (automatically opens the browser sidebar for this session). Use target="builtin" to force the built-in Playwright browser, target="external" to open/create a tab in a connected real browser (optionally specify browser name/instanceId such as "quark", "edge", or "chrome"), or omit target ("auto") to keep existing behavior (reuse active external tab if controlled, otherwise use built-in). Default viewport is "follow".',
    timeoutMs: 30000,
    parameters: {
      url: { type: 'string', required: true, description: 'Target URL to open.' },
      target: { type: 'string', description: 'Optional target browser mode: "auto" (default), "builtin", or "external".' },
      browser: { type: 'string', description: 'Optional real browser selector (instanceId or name keyword like "quark", "edge", "chrome") used when target="external".' },
      viewport: { type: 'string', description: 'Optional viewport preset: "desktop" (1440x900), "mobile" (390x844), or "follow".' },
      width: { type: 'number', description: 'Optional custom viewport width (used together with height).' },
      height: { type: 'number', description: 'Optional custom viewport height (used together with width).' }
    },
    output: jsonOutput,
    execute: async (args, exec) => {
      const vp = (args.width && args.height)
        ? { width: args.width, height: args.height }
        : args.viewport
      return cleanJson(await manager.open(sessionIdOf(exec && exec.agent), args.url, {
        viewport: vp,
        target: args.target,
        browser: args.browser
      }))
    }
  }))

  ctx.tools.register(defineTool({
    name: 'browser_snapshot',
    description: 'Inspect the current page of this session in the DSH AI browser. Returns { url, title, viewport, scroll, items[] } — note the interactive elements array is named "items" (NOT "elements"). Modal/dialog items are listed first (inModal:true); password values are masked. Every item.box { x, y, w, h } and viewport { width, height } are in CSS viewport pixels (matching browser_act coordinates), whereas attached PNG screenshots may be DPR-scaled physical pixels.',
    timeoutMs: 20000,
    parameters: {
      maxItems: { type: 'number', description: 'Max interactive elements to return in items[] (default 120, max 300).' },
      selector: { type: 'string', description: 'Optional CSS selector to scope the snapshot to a subtree (reduces output size on large pages).' },
      includeScreenshot: { type: 'boolean', description: 'Also save a PNG screenshot, return its path, and attach the image directly when supported.' }
    },
    output: snapshotOutput,
    execute: async (args, exec) => {
      const res = await manager.snapshot(sessionIdOf(exec && exec.agent), {
        maxItems: args.maxItems,
        selector: args.selector,
        includeScreenshot: !!args.includeScreenshot
      })
      if (args.includeScreenshot && res && res.screenshotPath) {
        const image = await attachScreenshotImage(exec, res.screenshotPath)
        if (image) res.image = image
      }
      return cleanJson(res)
    }
  }))

  ctx.tools.register(defineTool({
    name: 'browser_act',
    description: 'Execute one or a batch of browser actions on this session\'s page in a single call (works on both built-in Playwright tabs and external Chrome relay tabs; ideal for PTC mode). Locator priority: ALWAYS prefer semantic locators — selector (from browser_snapshot items[].selector), text (+ exact), or role+name — and use raw x/y coordinates ONLY as a last resort (e.g. canvas, icon-only controls, or after semantic locators fail). Coordinate space: all x/y/fromX/fromY/toX/toY values MUST be CSS viewport pixels (from browser_snapshot viewport & items[].box), NEVER raw screenshot pixel coordinates when DPR > 1 (PNG pixel dimensions may exceed CSS viewport size). Scroll uses CSS pixels (try dy:500, not wheel ticks). External selectors must be standard CSS. Use insertText with explicit text at the caret, fill with value to replace. Supported step actions: click, fill, insertText, select, press, hover, drag (drag splitter/slider from selector or fromX/fromY to toSelector, toX/toY, or dx/dy), mousedown, mousemove, mouseup (any unclosed mousedown auto-releases when browser_act returns unless keepPressed: true), scroll, wait (supports selector/role/text to wait for an element, or ms for delay), box, text, dialog (pre-arm next native alert/confirm/prompt), upload (inject local file paths into an <input type="file"> directly or via clicking an upload trigger button without triggering an OS dialog).',
    timeoutMs: 60000,
    parameters: {
      steps: {
        type: 'array',
        required: true,
        description: 'Ordered list of step objects, e.g. [{action:"click", selector:"#btn"}, {action:"click", text:"Submit", exact:true}, {action:"drag", selector:".resizer", dx:120}, {action:"text", selector:".card"}].',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', required: true, description: 'click | fill | insertText (aliases paste, typeText) | select | press | hover | drag | mousedown | mousemove | mouseup | scroll | wait | box | text | dialog | upload' },
            selector: { type: 'string', description: 'CSS or Playwright selector (prefer items[].selector from browser_snapshot; :has()/:text-is() work on built-in tabs while external relay tabs use standard CSS; can be combined with text/exact to filter by text; also works with action="scroll" for a nested container).' },
            role: { type: 'string', description: 'ARIA role for getByRole.' },
            name: { type: 'string', description: 'Accessible name paired with role.' },
            text: { type: 'string', description: 'Visible text locator (preferred when selector is generic or on external relay tabs; can be combined with selector/role as a text filter).' },
            exact: { type: 'boolean', description: 'Exact text match when using text locator or selector+text filter.' },
            value: { type: 'string', description: 'Input text for fill or insertText, or option value for select.' },
            label: { type: 'string', description: 'Option label text for action="select".' },
            index: { type: 'number', description: '0-based option index for action="select".' },
            all: { type: 'boolean', description: 'For action="text": true to return texts[] of all matching visible elements (returns [] immediately if none match).' },
            maxChars: { type: 'number', description: 'For action="text": max characters per item (default 1500, max 8000).' },
            key: { type: 'string', description: 'Key name or combo for press (e.g. Enter, Escape, Control+v).' },
            dx: { type: 'number', description: 'Horizontal delta for scroll, drag, or mousemove.' },
            wheel: { type: 'boolean', description: 'External scroll without selector: use native wheel events for custom controls. Check moved=false before retrying DOM scroll.' },
            dy: { type: 'number', description: 'Vertical delta in CSS pixels (scroll down 500, up -500).' },
            state: { type: 'string', description: 'wait for visible (default), hidden, attached or detached.' },
            ms: { type: 'number', description: 'Delay milliseconds for wait (omit when waiting on selector/role/text).' },
            accept: { type: 'boolean', description: 'For action="dialog": true to accept/OK (default), false to dismiss/Cancel.' },
            promptText: { type: 'string', description: 'For action="dialog": text to enter into a prompt() dialog.' },
            files: { type: 'array', items: { type: 'string' }, description: 'For action="upload": list of local file paths to upload (pass [] to clear selection).' },
            file: { type: 'string', description: 'For action="upload": single local file path (alternative to files).' },
            button: { type: 'string', description: 'Mouse button for click/mousedown/mouseup/drag: "left" (default) | "right" | "middle".' },
            keepPressed: { type: 'boolean', description: 'For action="mousedown": true to keep button held across browser_act calls (default false: auto-releases at end of browser_act).' },
            fromX: { type: 'number', description: 'Start X coordinate for drag.' },
            fromY: { type: 'number', description: 'Start Y coordinate for drag.' },
            toX: { type: 'number', description: 'Target X coordinate for drag, mousemove, or mouseup.' },
            toY: { type: 'number', description: 'Target Y coordinate for drag, mousemove, or mouseup.' },
            toSelector: { type: 'string', description: 'Target element selector for action="drag".' },
            steps: { type: 'number', description: 'Interpolation step count for drag (default 12) or mousemove (default 8).' },
            x: { type: 'number', description: 'Last-resort CSS viewport X coordinate (NOT screenshot physical pixel X when DPR > 1) for click, hover, mousedown, mousemove, mouseup, or drag.' },
            y: { type: 'number', description: 'Last-resort CSS viewport Y coordinate (NOT screenshot physical pixel Y when DPR > 1) for click, hover, mousedown, mousemove, mouseup, or drag.' },
            timeoutMs: { type: 'number', description: 'External scroll after attachment: 300–10000 ms, default 3000. Locator timeout in ms (default 1000, or 4500 for action="wait").' },
            stopOnError: { type: 'boolean', description: 'Default true (throws immediately on step failure). Only set false for probing optional elements, paired with short timeoutMs.' }
          }
        }
      }
    },
    output: actOutput,
    execute: async (args, exec) => {
      return cleanJson(await manager.act(sessionIdOf(exec && exec.agent), args.steps))
    }
  }))

  ctx.tools.register(defineTool({
    name: 'browser_screenshot',
    description: 'Capture PNG (attached for vision). For precise actions use grid or preview points in browser_act CSS viewport coordinates, never raw image pixels. Marking does not interact. Recapture after page changes.',
    timeoutMs: 20000,
    parameters: {
      grid: { type: 'boolean', description: 'Show CSS rulers and grid. Defaults on for zoom.' },
      shotId: { type: 'string', description: 'Reuse an original viewport image from this tab without recapturing. Up to 5 min.' },
      points: {
        type: 'array', description: 'Up to 8 numbered crosshairs in CSS pixels, origin top left.',
        items: { type: 'object', additionalProperties: false, properties: { x: { type: 'number', required: true }, y: { type: 'number', required: true } } }
      },
      zoom: { type: 'number', description: '2, 3 or 4 around one point, keeping absolute CSS labels.' },
      fullPage: { type: 'boolean', description: 'Full scrollable page. No coordinate options.' },
      path: { type: 'string', description: 'Optional custom output PNG file path.' }
    },
    output: jsonWithOptionalImageOutput,
    execute: async (args, exec) => {
      const res = await manager.screenshot(sessionIdOf(exec && exec.agent), args)
      if (res && res.path) {
        const image = await attachScreenshotImage(exec, res.path)
        if (image) res.image = image
      }
      return cleanJson(res)
    }
  }))
}
