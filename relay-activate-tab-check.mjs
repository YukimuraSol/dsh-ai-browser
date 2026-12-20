/**
 * relay-activate-tab-check.mjs — behavioral test for the real activate_tab
 * block in extension-relay/background.js:
 *  - BG_TAB (window NOT minimized): only tabs.update(active), NEVER windows.update
 *  - MINIMIZED window: restore + focus (unchanged behavior)
 *  - focusWindow:false: never touch the window
 * The real code block is extracted from background.js and driven with a mock
 * chrome API in a vm, so this tests actual behavior, not a re-implementation.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const src = fs.readFileSync(join(__dirname, 'extension-relay', 'background.js'), 'utf8')
const start = src.indexOf("if (method === 'activate_tab')")
const end = src.indexOf("if (method === 'detach')", start)
assert.ok(start > 0 && end > start, 'activate_tab block located')
const block = src.slice(start, end).trim()

function makeChrome(winState) {
  const calls = { tabsUpdate: [], windowsUpdate: [] }
  const chrome = {
    tabs: {
      get: async (id) => ({ id, windowId: 100, active: winState !== 'BG_TAB' }),
      update: async (id, opts) => { calls.tabsUpdate.push([id, opts]); return {} },
    },
    windows: {
      get: async (id) => ({ id, state: winState === 'MINIMIZED' ? 'minimized' : 'normal' }),
      update: async (id, opts) => { calls.windowsUpdate.push([id, opts]); return {} },
    },
  }
  return { chrome, calls }
}

async function execActivate(winState, params = {}) {
  const { chrome, calls } = makeChrome(winState)
  const ctx = vm.createContext({ chrome, refreshTabsAndDiff: async () => {}, console })
  const fn = vm.runInContext(`(async (tabId, params, method) => { ${block} })`, ctx)
  const res = await fn(1, params, 'activate_tab')
  return { res, calls }
}

async function run() {
  // BG_TAB: activate the tab but never raise the window
  const bg = await execActivate('BG_TAB', { focusWindow: true })
  assert.equal(bg.res.ok, true)
  assert.ok(bg.calls.tabsUpdate.some(([, o]) => o.active === true), 'tab activated')
  assert.equal(bg.calls.windowsUpdate.length, 0, 'BG_TAB must NOT raise/focus the window')
  console.log('[PASS] BG_TAB: tabs.update only, no windows.update focused')

  // MINIMIZED: restore + focus preserved
  const min = await execActivate('MINIMIZED', { focusWindow: true })
  assert.ok(min.calls.tabsUpdate.some(([, o]) => o.active === true))
  assert.ok(min.calls.windowsUpdate.some(([, o]) => o.state === 'normal' && o.focused === true), 'minimized window restored + focused')
  console.log('[PASS] MINIMIZED: restore + focus preserved')

  // focusWindow:false: never touch the window
  const nf = await execActivate('MINIMIZED', { focusWindow: false })
  assert.ok(nf.calls.tabsUpdate.some(([, o]) => o.active === true))
  assert.equal(nf.calls.windowsUpdate.length, 0, 'focusWindow:false never touches window')
  console.log('[PASS] focusWindow:false: no window update')

  console.log('\nALL ACTIVATE_TAB CHECKS PASSED!')
}
run().catch((e) => { console.error(e); process.exit(1) })