/**
 * dsh-ai-browser — host half.
 *
 * Owns one persistent Playwright/Chromium instance per DSH host, isolates tabs
 * and live streams per sessionId, pushes auto-open events to control clients,
 * forwards manual input via CDP, and binds 6 agent tools to exec.agent.session.id.
 */
import { basename, join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { WebSocketServer } from 'ws'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { BrowserManager } from './browser-manager.js'
import { isLocalOrigin } from './origin-policy.js'
import { UiBlockCaptureBridge } from './ui-block-capture-bridge.js'

export const name = 'dsh-ai-browser'
export const inject = ['tools', 'webServer']

const WS_PATH = '/ai-browser/ws'
const HEALTH_PATH = '/ai-browser/health'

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

function writeJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  })
  res.end(body)
}

export function apply(ctx, config = {}) {
  const dshHome = resolveDshHome()
  /** sessionId -> 主会话 agent 实例；标签页控制权变化时用它把通知注入上下文。 */
  const mainAgents = new Map()
  const manager = new BrowserManager({
    executablePath: config.executablePath,
    playwrightPath: config.playwrightPath,
    profileDir: config.profileDir || join(dshHome, 'ai-browser-profile'),
    shotsDir: config.shotsDir || join(dshHome, 'ai-browser-shots'),
    browsersDir: config.browsersDir || join(dshHome, 'ai-browser-browsers'),
    defaultViewportMode: config.defaultViewportMode || 'follow',
    screencastQuality: config.screencastQuality ?? 75,
    maxFps: config.maxFps ?? 15,
    // 用户点「中断控制」或关闭 AI 接管的标签页：agent.inject 把状态通知送进上下文。
    // running 时它在最近一步边界被认领；idle 时静默排队，绝不唤醒驱动。
    onControlLost: (info) => {
      try {
        const agent = mainAgents.get(info.sessionId)
        if (!agent || typeof agent.inject !== 'function') return
        if (isSubagentAgent(agent)) return
        agent.inject(createUserMessage({
          content: [{ type: 'text', text: controlLostText(info) }],
          source: { kind: 'dsh-ai-browser', summary: 'AI 浏览器状态通知' }
        }))
      } catch {}
    }
  })

  const captureBridge = new UiBlockCaptureBridge({
    manager,
    getPort: () => ctx.webServer && ctx.webServer.port,
    dshHome
  })
  captureBridge.start()

  ctx.effect(() => () => {
    captureBridge.dispose()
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

  // Read-only health route
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: HEALTH_PATH,
    handler: (req, res) => {
      let sid = '__default__'
      try {
        const u = new URL(req.url || '/', 'http://127.0.0.1')
        sid = u.searchParams.get('sessionId') || '__default__'
      } catch {}
      writeJson(res, 200, { ok: true, service: name, ...manager.getState(sid), captureBridge: captureBridge.getStatus() })
    }
  }), 'dsh-ai-browser: health route')

  // Live screencast + input + control WebSocket upgrade
  const wss = new WebSocketServer({ noServer: true })
  ctx.effect(() => () => {
    try { wss.close() } catch {}
  }, 'dsh-ai-browser: close ws server')

  ctx.effect(() => ctx.webServer.registerUpgrade({
    path: WS_PATH,
    handler: (req, socket, head) => {
      if (!isLocalOrigin(req)) {
        socket.destroy()
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        let role = 'tab'
        let sid = '__default__'
        let reqPageId = null
        let forceNewTab = false
        try {
          const u = new URL(req.url || '/', 'http://127.0.0.1')
          role = u.searchParams.get('role') || 'tab'
          sid = u.searchParams.get('sessionId') || '__default__'
          reqPageId = u.searchParams.get('pageId') || null
          forceNewTab = u.searchParams.get('newTab') === '1'
        } catch {}

        const client = {
          visible: true,
          pageId: reqPageId,
          send(obj) {
            if (ws.readyState === 1) ws.send(JSON.stringify(obj))
          },
          sendBinary(buf) {
            if (ws.readyState === 1) ws.send(buf, { binary: true })
          }
        }

        if (role === 'control') {
          manager.addControlClient(client)
          ws.on('message', (raw) => {
            let msg
            try { msg = JSON.parse(String(raw)) } catch { return }
            if (msg && msg.type === 'sidebar-closed' && msg.sessionId) {
              manager.setSidebarClosed(msg.sessionId, msg.pageId || null, { forceClose: true }).catch(() => {})
            }
          })
          ws.on('close', () => {
            manager.removeControlClient(client)
          })
          return
        }

        const boundPageId = manager.addClient(sid, reqPageId, client, { newTab: forceNewTab })

        ws.on('message', async (raw) => {
          let msg
          try { msg = JSON.parse(String(raw)) } catch { return }
          try {
            if (msg.type === 'visibility') {
              manager.setClientVisible(sid, client, !!msg.visible)
            } else if (msg.type === 'start') {
              await manager.ensureStarted(sid, { pageId: boundPageId, fromUi: true })
            } else if (msg.type === 'goto' && msg.url) {
              await manager.open(sid, msg.url, { pageId: boundPageId, fromUi: true })
            } else if (msg.type === 'nav') {
              await manager.navigateNav(sid, boundPageId, msg.action)
            } else if (msg.type === 'viewport') {
              await manager.setViewportMode(msg.mode, { width: msg.width, height: msg.height }, { initOnly: !!msg.initOnly, client })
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
            } else if (msg.type === 'close') {
              await manager.setSidebarClosed(sid, boundPageId, { forceClose: true })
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
  const jsonWithOptionalImageOutput = {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {},
      description: 'Structured JSON result from DSH AI browser, with optional inline image attachment.'
    },
    render: (_args, value) => {
      if (value && typeof value === 'object' && value.image && value.image.attachmentId) {
        return [
          { type: 'text', text: JSON.stringify(value) },
          { type: 'image', attachment: value.image }
        ]
      }
      return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]
    }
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
    description: 'Check whether the built-in DSH AI browser has active tabs for this session, its current URL, title, global viewport mode/size, the open tabs of this session (each with aiControlled: whether that tab is currently AI-controlled), and aiControlledPageId: the one tab AI controls (null = every tab is a free page the user operates directly). Does not launch the browser if closed.',
    timeoutMs: 10000,
    parameters: {},
    output: jsonOutput,
    execute: async (_args, exec) => {
      return cleanJson(await manager.getStatus(sessionIdOf(exec && exec.agent)))
    }
  }))

  ctx.tools.register(defineTool({
    name: 'browser_control',
    description: 'Manage DSH AI browser global viewport mode ("follow", "desktop" 1440x900, "mobile" 390x844 — default is "follow"; switch to "desktop" or "mobile" only when specifically needed; all 3 modes remain switchable even when all sidebars are closed, and "follow" degrades to 1440x900 when no sidebar is open), manage this session\'s tabs ("tab_list" | "tab_switch" | "tab_takeover" | "tab_new" | "tab_close"), or close this session\'s browser tabs ("close"). Only one tab per session can be AI-controlled at a time: browser_open and tab_new take over the page they open; tab_switch and tab_takeover point AI control at an existing tab (including one the user opened or one the user took back); the previously controlled tab becomes a free page. When no tab is AI-controlled, every tab is a free page the user operates directly — take one over with tab_takeover before browser_act / browser_snapshot / browser_screenshot.',
    timeoutMs: 15000,
    parameters: {
      action: { type: 'string', required: true, description: 'viewport | tab_list | tab_switch | tab_takeover | tab_new | tab_close | close' },
      viewport: { type: 'string', description: 'For action="viewport": "follow" | "desktop" | "mobile".' },
      width: { type: 'number', description: 'Optional custom viewport width (paired with height for action="viewport").' },
      height: { type: 'number', description: 'Optional custom viewport height (paired with width for action="viewport").' },
      index: { type: 'number', description: '0-based tab index for "tab_switch", "tab_takeover" or "tab_close".' },
      pageId: { type: 'string', description: 'Optional tab pageId (from tab_list) for "tab_switch" or "tab_takeover"; takes precedence over index.' }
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
    description: 'Open or navigate this session\'s AI-controlled tab in the built-in DSH AI browser to a URL (automatically opens the AI browser sidebar for this session). The page it opens or navigates becomes the session\'s AI-controlled tab (if another tab was AI-controlled, it returns to being a free page); when no tab is AI-controlled, a new tab is opened and taken over — a tab the user opened is never hijacked. Default viewport is "follow" — omit viewport unless you specifically need "desktop" (1440x900) or "mobile" (390x844).',
    timeoutMs: 30000,
    parameters: {
      url: { type: 'string', required: true, description: 'Target URL to open.' },
      viewport: { type: 'string', description: 'Optional viewport preset: "desktop" (1440x900), "mobile" (390x844), or "follow".' },
      width: { type: 'number', description: 'Optional custom viewport width (used together with height).' },
      height: { type: 'number', description: 'Optional custom viewport height (used together with width).' }
    },
    output: jsonOutput,
    execute: async (args, exec) => {
      const vp = (args.width && args.height)
        ? { width: args.width, height: args.height }
        : args.viewport
      return cleanJson(await manager.open(sessionIdOf(exec && exec.agent), args.url, { viewport: vp }))
    }
  }))

  ctx.tools.register(defineTool({
    name: 'browser_snapshot',
    description: 'Inspect the current page of this session in the DSH AI browser: returns URL, title, viewport, scroll position, and a compact list of visible interactive elements with CSS selectors and bounding boxes.',
    timeoutMs: 20000,
    parameters: {
      maxItems: { type: 'number', description: 'Max interactive elements to return (default 120, max 300).' },
      selector: { type: 'string', description: 'Optional CSS selector to scope the snapshot to a subtree (reduces output size on large pages).' },
      includeScreenshot: { type: 'boolean', description: 'Also save a PNG screenshot, return its path, and attach the image directly when supported.' }
    },
    output: jsonWithOptionalImageOutput,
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
    description: 'Execute one or a batch of Playwright Locator browser actions on this session\'s page in a single call (ideal for PTC mode). Supported step actions: click, fill, select, press, hover, drag (drag splitter/slider from selector or fromX/fromY to toSelector, toX/toY, or dx/dy), mousedown, mousemove, mouseup (any unclosed mousedown auto-releases when browser_act returns unless keepPressed: true), scroll, wait (supports selector/role/text to wait for an element, or ms for delay), box, text, dialog (pre-arm next native alert/confirm/prompt).',
    timeoutMs: 60000,
    parameters: {
      steps: {
        type: 'array',
        required: true,
        description: 'Ordered list of step objects, e.g. [{action:"click", selector:"#btn"}, {action:"drag", selector:".resizer", dx:120}, {action:"text", selector:".card"}].',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', required: true, description: 'click | fill | select | press | hover | drag | mousedown | mousemove | mouseup | scroll | wait | box | text | dialog' },
            selector: { type: 'string', description: 'CSS or Playwright selector (supports :has(), :text-is(); can be combined with text/exact to filter by text; also works with action="scroll" for a nested container).' },
            role: { type: 'string', description: 'ARIA role for getByRole.' },
            name: { type: 'string', description: 'Accessible name paired with role.' },
            text: { type: 'string', description: 'Text for getByText (or combined with selector/role as a text filter).' },
            exact: { type: 'boolean', description: 'Exact text match when using text locator or selector+text filter.' },
            value: { type: 'string', description: 'Input text for fill, or option value for select.' },
            label: { type: 'string', description: 'Option label text for action="select".' },
            index: { type: 'number', description: '0-based option index for action="select".' },
            all: { type: 'boolean', description: 'For action="text": true to return texts[] of all matching visible elements (returns [] immediately if none match).' },
            maxChars: { type: 'number', description: 'For action="text": max characters per item (default 1500, max 8000).' },
            key: { type: 'string', description: 'Key name for press (e.g. Enter, Escape).' },
            dx: { type: 'number', description: 'Horizontal delta for scroll, drag, or mousemove.' },
            dy: { type: 'number', description: 'Vertical delta for scroll, drag, or mousemove.' },
            ms: { type: 'number', description: 'Delay milliseconds for wait (omit when waiting on selector/role/text).' },
            accept: { type: 'boolean', description: 'For action="dialog": true to accept/OK (default), false to dismiss/Cancel.' },
            promptText: { type: 'string', description: 'For action="dialog": text to enter into a prompt() dialog.' },
            button: { type: 'string', description: 'Mouse button for mousedown/mouseup/drag: "left" (default) | "right" | "middle".' },
            keepPressed: { type: 'boolean', description: 'For action="mousedown": true to keep button held across browser_act calls (default false: auto-releases at end of browser_act).' },
            fromX: { type: 'number', description: 'Start X coordinate for drag.' },
            fromY: { type: 'number', description: 'Start Y coordinate for drag.' },
            toX: { type: 'number', description: 'Target X coordinate for drag, mousemove, or mouseup.' },
            toY: { type: 'number', description: 'Target Y coordinate for drag, mousemove, or mouseup.' },
            toSelector: { type: 'string', description: 'Target element selector for action="drag".' },
            steps: { type: 'number', description: 'Interpolation step count for drag (default 12) or mousemove (default 8).' },
            x: { type: 'number', description: 'Optional viewport X coordinate for click, hover, mousedown, mousemove, mouseup, or drag.' },
            y: { type: 'number', description: 'Optional viewport Y coordinate for click, hover, mousedown, mousemove, mouseup, or drag.' },
            timeoutMs: { type: 'number', description: 'Per-step timeout in ms (default 1000, or 4500 for action="wait").' },
            stopOnError: { type: 'boolean', description: 'Default true (throws immediately on step failure). Only set false for probing optional elements, paired with short timeoutMs.' }
          }
        }
      }
    },
    output: jsonOutput,
    execute: async (args, exec) => {
      return cleanJson(await manager.act(sessionIdOf(exec && exec.agent), args.steps))
    }
  }))

  ctx.tools.register(defineTool({
    name: 'browser_screenshot',
    description: 'Capture a PNG screenshot of this session\'s current page in the DSH AI browser, return its saved file path, and attach the image directly when the current model supports vision (no extra read_image call needed).',
    timeoutMs: 20000,
    parameters: {
      fullPage: { type: 'boolean', description: 'Capture full scrollable page instead of viewport only.' },
      path: { type: 'string', description: 'Optional custom output PNG file path.' }
    },
    output: jsonWithOptionalImageOutput,
    execute: async (args, exec) => {
      const res = await manager.screenshot(sessionIdOf(exec && exec.agent), { fullPage: !!args.fullPage, path: args.path })
      if (res && res.path) {
        const image = await attachScreenshotImage(exec, res.path)
        if (image) res.image = image
      }
      return cleanJson(res)
    }
  }))
}
