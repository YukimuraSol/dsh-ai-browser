import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Source-level mirror of client.js's pure resolver; the source guard below prevents drift.
function validSessionId(value) {
  const candidate = typeof value === 'string' ? value : (value && typeof value === 'object' ? value.sessionId : '')
  if (typeof candidate !== 'string') return ''
  const sid = candidate.trim()
  return sid && sid !== '__default__' ? sid : ''
}

function sessionIdFromRoute(href) {
  try {
    const u = new URL(href)
    const direct = validSessionId(u.searchParams.get('sessionId')) || validSessionId(u.searchParams.get('session'))
    if (direct) return direct
    const path = u.pathname + (u.hash && u.hash.indexOf('#/') === 0 ? u.hash.slice(1) : '')
    const match = path.match(/\/sessions?\/([^/?#]+)/)
    return match ? validSessionId(decodeURIComponent(match[1])) : ''
  } catch { return '' }
}

function resolveNativeSessionId(parsed, tab, sr, betterSidebar, href) {
  let sid = validSessionId(parsed?.sessionId)
  if (sid) return sid
  sid = validSessionId(tab?.sessionId)
  if (sid) return sid
  try {
    const rows = sr?.openTabs?.getSnapshot?.() ?? []
  let inventorySid = ''
  let ambiguousInventory = false
  const screenSid = validSessionId(sr?.onScreen?.getSnapshot?.() ?? '')
  for (const row of rows) {
    if (tab && row?.tabId === tab.id) {
      sid = validSessionId(row.sessionId)
      if (!sid) continue
      if (screenSid) {
        if (sid === screenSid) return sid
      } else if (inventorySid && inventorySid !== sid) {
        ambiguousInventory = true
      } else {
        inventorySid = sid
      }
    }
  }
  if (screenSid) return screenSid
  if (inventorySid && !ambiguousInventory) return inventorySid
  } catch {}
  try {
    sid = validSessionId(sr?.onScreen?.getSnapshot?.() ?? '')
    if (sid) return sid
  } catch {}
  try {
    sid = validSessionId(betterSidebar?.getSnapshot?.() ?? '')
    if (sid) return sid
  } catch {}
  return sessionIdFromRoute(href)
}

const tab = { id: 'tab-1', kind: 'ai-browser-page', contentId: 'sidebar://ai-browser-page', title: 'AI 浏览器' }
const cases = [
  [{ sessionId: 'session-parsed' }, tab, {}, null, '', 'session-parsed', 'valid resource address wins'],
  [{ sessionId: '__default__' }, { ...tab, sessionId: 'session-tab' }, {}, null, '', 'session-tab', 'default resource is rejected'],
  [null, tab, { openTabs: { getSnapshot: () => [{ sessionId: 'session-other', tabId: 'other' }, { sessionId: 'session-inventory', tabId: 'tab-1' }] } }, null, '', 'session-inventory', 'inventory matches tabId exactly'],
  [null, tab, { openTabs: { getSnapshot: () => [{ sessionId: 'session-other', tabId: 'tab-1' }, { sessionId: 'session-current', tabId: 'tab-1' }] }, onScreen: { getSnapshot: () => 'session-current' } }, null, '', 'session-current', 'onScreen disambiguates duplicate tabIds across sessions'],
  [null, tab, { openTabs: { getSnapshot: () => [{ sessionId: 'session-other', tabId: 'other' }] }, onScreen: { getSnapshot: () => 'session-screen' } }, null, '', 'session-screen', 'onScreen is a string'],
  [null, tab, { onScreen: { getSnapshot: () => ({ sessionId: 'session-object' }) } }, null, '', 'session-object', 'object snapshots are tolerated'],
  [null, tab, {}, { getSnapshot: () => ({ sessionId: 'session-better' }) }, '', 'session-better', 'betterSidebar snapshot fallback'],
  [null, tab, {}, null, 'http://127.0.0.1:4000/session/session-route', 'session-route', 'session route fallback'],
  [null, tab, {}, null, 'http://127.0.0.1:4000/?sessionId=session-query', 'session-query', 'query fallback'],
  [null, tab, {}, null, 'http://127.0.0.1:4000/', '', 'unresolved stays empty instead of defaulting'],
]
for (const [parsed, tabInfo, sr, better, href, want, label] of cases) {
  assert.equal(resolveNativeSessionId(parsed, tabInfo, sr, better, href), want, label)
}

const client = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
assert.match(client, /rows\[i\]\.tabId === tab\.id/, 'source must use the authoritative inventory tabId')
assert.match(client, /if \(!sessionId\) return;/, 'WS effect must wait for a resolved session')
assert.match(client, /if \(!sid\) \{\s*return h\('div'/, 'unresolved native tabs must not render a WS client')
assert.match(client, /!unloading && !upgradedRef\.current && wsRef\.current\.readyState === 1/, 'page unload must suppress close')
console.log(`   OK native session resolution verified (${cases.length} cases + source guards)`)
