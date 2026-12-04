/**
 * dsh-ai-browser — host half.
 *
 * Owns a persistent Playwright/Chromium instance, streams live CDP screencast
 * frames over /ai-browser/ws to the dsh-better-sidebar tab, forwards manual
 * mouse/wheel/keyboard input back via CDP, and registers PTC-friendly Locator
 * agent tools (browser_open, browser_snapshot, browser_act, browser_screenshot,
 * browser_close).
 */
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { BrowserManager } from './browser-manager.js'

export const name = 'dsh-ai-browser'
export const inject = ['tools', 'webServer']

const WS_PATH = '/ai-browser/ws'
const HEALTH_PATH = '/ai-browser/health'

function resolveDshHome() {
  return process.env.DSH_HOME || process.cwd()
}

function isLocalOrigin(req) {
  const host = String(req.headers.host || '')
  const origin = String(req.headers.origin || '')
  if (!origin) return true
  try {
    const u = new URL(origin)
    return u.host === host || u.hostname === '127.0.0.1' || u.hostname === 'localhost'
  } catch {
    return false
  }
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
  const manager = new BrowserManager({
    executablePath: config.executablePath,
    playwrightPath: config.playwrightPath,
    profileDir: config.profileDir || join(dshHome, 'ai-browser-profile'),
    shotsDir: config.shotsDir || join(dshHome, 'ai-browser-shots'),
    defaultViewportMode: config.defaultViewportMode || 'follow',
    screencastQuality: config.screencastQuality ?? 75,
    maxFps: config.maxFps ?? 15
  })

  ctx.effect(() => () => {
    manager.dispose().catch(() => {})
  }, 'dsh-ai-browser: dispose browser manager')

  if (typeof ctx.on === 'function') {
    const runningAgents = new Set()
    ctx.on('agent/status', ({ agent, status }) => {
      const id = agent && (agent.id || agent)
      if (status === 'running') {
        if (id) runningAgents.add(id)
      } else if (status === 'idle') {
        if (id) runningAgents.delete(id)
        if (runningAgents.size === 0) manager.hideCursor()
      }
    }, { global: true })

    ctx.on('agent/assistant-stream', ({ frame }) => {
      if (frame && frame.type === 'start' && !manager.aiBusy) {
        manager.emitThinking()
      }
    }, { global: true })
  }

  // Read-only health route
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: HEALTH_PATH,
    handler: (req, res) => {
      writeJson(res, 200, { ok: true, service: name, ...manager.getState() })
    }
  }), 'dsh-ai-browser: health route')

  // Live screencast + input WebSocket upgrade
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
        const client = {
          visible: true,
          send(obj) {
            if (ws.readyState === 1) ws.send(JSON.stringify(obj))
          },
          sendBinary(buf) {
            if (ws.readyState === 1) ws.send(buf, { binary: true })
          }
        }
        manager.addClient(client)

        ws.on('message', async (raw) => {
          let msg
          try { msg = JSON.parse(String(raw)) } catch { return }
          try {
            if (msg.type === 'visibility') {
              manager.setClientVisible(client, !!msg.visible)
            } else if (msg.type === 'start') {
              await manager.ensureStarted()
            } else if (msg.type === 'goto' && msg.url) {
              await manager.open(msg.url)
            } else if (msg.type === 'nav') {
              await manager.navigateNav(msg.action)
            } else if (msg.type === 'viewport') {
              await manager.setViewportMode(msg.mode, { width: msg.width, height: msg.height })
            } else if (msg.type === 'takeover') {
              manager.setTakeover(!!msg.enabled)
            } else if (msg.type === 'input') {
              await manager.handleInput(msg)
            } else if (msg.type === 'close') {
              await manager.close()
            }
          } catch (err) {
            client.send({ type: 'error', message: err && err.message ? err.message : String(err) })
          }
        })

        ws.on('close', () => {
          manager.removeClient(client)
        })
      })
    }
  }), 'dsh-ai-browser: screencast WebSocket')

  // --- PTC-friendly Agent Tools ---

  const cleanJson = (v) => JSON.parse(JSON.stringify(v))
  const jsonOutput = {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {},
      description: 'Structured JSON result from DSH AI browser.'
    },
    render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
  }

  ctx.tools.register(defineTool({
    name: 'browser_status',
    description: 'Check whether the built-in DSH AI browser is running, its current URL, title, viewport, open tabs, and whether human takeover mode is active (does not launch the browser if closed).',
    timeoutMs: 10000,
    parameters: {},
    output: jsonOutput,
    execute: async () => {
      return cleanJson(await manager.getStatus())
    }
  }))

  ctx.tools.register(defineTool({
    name: 'browser_tabs',
    description: 'List, switch, open, or close tabs in the built-in DSH AI browser ("list" | "switch" | "new" | "close").',
    timeoutMs: 15000,
    parameters: {
      action: { type: 'string', required: true, description: 'list | switch | new | close' },
      index: { type: 'number', description: '0-based tab index for "switch" or "close".' }
    },
    output: jsonOutput,
    execute: async (args) => {
      return cleanJson(await manager.manageTabs(args.action, args.index))
    }
  }))

  ctx.tools.register(defineTool({
    name: 'browser_open',
    description: 'Open or navigate the built-in DSH AI browser to a URL. Optionally set viewport mode ("follow", "desktop" 1440x900, "mobile" 390x844, or custom {width, height}).',
    timeoutMs: 30000,
    parameters: {
      url: { type: 'string', required: true, description: 'Target URL to open.' },
      viewport: { type: 'string', description: 'Optional viewport preset: "desktop" (1440x900), "mobile" (390x844), or "follow".' },
      width: { type: 'number', description: 'Optional custom viewport width (used together with height).' },
      height: { type: 'number', description: 'Optional custom viewport height (used together with width).' }
    },
    output: jsonOutput,
    execute: async (args) => {
      const vp = (args.width && args.height)
        ? { width: args.width, height: args.height }
        : args.viewport
      return cleanJson(await manager.open(args.url, { viewport: vp }))
    }
  }))

  ctx.tools.register(defineTool({
    name: 'browser_snapshot',
    description: 'Inspect the current page in the DSH AI browser: returns URL, title, viewport, scroll position, and a compact list of visible interactive elements with CSS selectors and bounding boxes.',
    timeoutMs: 20000,
    parameters: {
      maxItems: { type: 'number', description: 'Max interactive elements to return (default 120, max 300).' },
      includeScreenshot: { type: 'boolean', description: 'Also save a PNG screenshot and return its file path.' }
    },
    output: jsonOutput,
    execute: async (args) => {
      return cleanJson(await manager.snapshot({
        maxItems: args.maxItems,
        includeScreenshot: !!args.includeScreenshot
      }))
    }
  }))

  ctx.tools.register(defineTool({
    name: 'browser_act',
    description: 'Execute one or a batch of Playwright Locator browser actions in a single call (ideal for PTC mode). Supported step actions: click, fill, press, hover, scroll, wait, box, text.',
    timeoutMs: 60000,
    parameters: {
      steps: {
        type: 'array',
        required: true,
        description: 'Ordered list of step objects, e.g. [{action:"click", selector:"#btn"}, {action:"wait", ms:300}, {action:"box", selector:".card"}].',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', required: true, description: 'click | fill | press | hover | scroll | wait | box | text' },
            selector: { type: 'string', description: 'CSS selector for Locator.' },
            role: { type: 'string', description: 'ARIA role for getByRole.' },
            name: { type: 'string', description: 'Accessible name paired with role.' },
            text: { type: 'string', description: 'Text for getByText.' },
            value: { type: 'string', description: 'Input text for fill.' },
            key: { type: 'string', description: 'Key name for press (e.g. Enter, Escape).' },
            dx: { type: 'number', description: 'Horizontal scroll delta for scroll.' },
            dy: { type: 'number', description: 'Vertical scroll delta for scroll.' },
            ms: { type: 'number', description: 'Delay milliseconds for wait.' },
            x: { type: 'number', description: 'Optional viewport X coordinate for click.' },
            y: { type: 'number', description: 'Optional viewport Y coordinate for click.' },
            timeoutMs: { type: 'number', description: 'Per-step timeout in ms (default 10000).' }
          }
        }
      }
    },
    output: jsonOutput,
    execute: async (args) => {
      return cleanJson(await manager.act(args.steps))
    }
  }))

  ctx.tools.register(defineTool({
    name: 'browser_screenshot',
    description: 'Capture a PNG screenshot of the current page in the DSH AI browser and return its saved file path.',
    timeoutMs: 20000,
    parameters: {
      fullPage: { type: 'boolean', description: 'Capture full scrollable page instead of viewport only.' },
      path: { type: 'string', description: 'Optional custom output PNG file path.' }
    },
    output: jsonOutput,
    execute: async (args) => {
      return cleanJson(await manager.screenshot({ fullPage: !!args.fullPage, path: args.path }))
    }
  }))

  ctx.tools.register(defineTool({
    name: 'browser_close',
    description: 'Close the running DSH AI browser instance and free memory (persistent profile cookies remain on disk).',
    timeoutMs: 15000,
    parameters: {},
    output: jsonOutput,
    execute: async () => {
      return cleanJson(await manager.close())
    }
  }))
}
