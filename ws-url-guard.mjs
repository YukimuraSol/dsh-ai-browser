import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/**
 * Guard: the self-check's `buildWsUrl` mirror is only meaningful while
 * client.js builds the same way. If client.js stops reading the transport base,
 * stops upgrading http->ws, or starts resolving through `location.host` alone,
 * this fails and the mirror must be updated with it.
 */
const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

assert.ok(
  source.includes('__DSH_TRANSPORT__'),
  'client.js must read __DSH_TRANSPORT__.streamBaseUrl for the Desktop shell'
)
assert.ok(
  source.includes('streamBaseUrl'),
  'client.js must read the streamBaseUrl field specifically'
)
assert.ok(
  source.includes("new URL('/ai-browser/ws', wsBase())"),
  'client.js must resolve the route through a base URL, not string-concatenate location.host'
)
assert.ok(
  !/return\s+proto\s*\+\s*'\/\/'\s*\+\s*location\.host/.test(source),
  'client.js must not go back to concatenating location.host (ws://app on the Desktop shell)'
)
assert.ok(
  source.includes("url.protocol = 'wss:'"),
  'client.js must upgrade http: to wss:'
)

console.log('   OK client.js still matches the ws-url self-check mirror')
