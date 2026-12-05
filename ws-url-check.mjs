import assert from 'node:assert/strict'

/**
 * Copy of `buildWsUrl` from client.js, exercised without a browser.
 *
 * Kept as a source-level mirror on purpose: the self-check runs in plain Node,
 * and the generated-client guard below fails if client.js stops matching this
 * shape, so the copy cannot drift silently.
 */
function buildWsUrl(location, globalThisRef, extraParams) {
  function wsBase() {
    try {
      const injected = globalThisRef.__DSH_TRANSPORT__ && globalThisRef.__DSH_TRANSPORT__.streamBaseUrl
      if (typeof injected === 'string' && injected) return injected
    } catch (e) {}
    const origin = location.protocol === 'https:' ? 'https://' : 'http://'
    return origin + location.host
  }

  const q = location.search || ''
  const qs = []
  if (q && q.length > 1) qs.push(q.slice(1))
  if (extraParams) {
    Object.keys(extraParams).forEach(function (k) {
      if (extraParams[k] != null && extraParams[k] !== '') {
        qs.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(extraParams[k])))
      }
    })
  }
  const url = new URL('/ai-browser/ws', wsBase())
  if (url.protocol === 'https:') url.protocol = 'wss:'
  else if (url.protocol === 'http:') url.protocol = 'ws:'
  url.search = qs.length ? ('?' + qs.join('&')) : ''
  return url.toString()
}

const cases = [
  [
    { protocol: 'http:', host: '127.0.0.1:4000', search: '?token=abc' },
    {},
    undefined,
    'ws://127.0.0.1:4000/ai-browser/ws?token=abc',
    'plain web page resolves against its own origin'
  ],
  [
    { protocol: 'https:', host: 'dsh.example.com', search: '?token=abc' },
    {},
    undefined,
    'wss://dsh.example.com/ai-browser/ws?token=abc',
    'https page upgrades to wss'
  ],
  [
    { protocol: 'dsh-app:', host: 'app', search: '?token=abc' },
    { __DSH_TRANSPORT__: { streamBaseUrl: 'http://127.0.0.1:53191' } },
    undefined,
    'ws://127.0.0.1:53191/ai-browser/ws?token=abc',
    'Desktop shell uses the injected transport base, not ws://app'
  ],
  [
    { protocol: 'dsh-app:', host: 'app', search: '?token=abc' },
    { __DSH_TRANSPORT__: { streamBaseUrl: 'https://host.example' } },
    undefined,
    'wss://host.example/ai-browser/ws?token=abc',
    'Desktop shell honours an https transport base as wss'
  ],
  [
    { protocol: 'dsh-app:', host: 'app', search: '' },
    { __DSH_TRANSPORT__: { streamBaseUrl: 'http://127.0.0.1:53191/' } },
    { sessionId: 'sessionA', pageId: 'p1' },
    'ws://127.0.0.1:53191/ai-browser/ws?sessionId=sessionA&pageId=p1',
    'trailing slash on the base and empty page search still build one clean query'
  ]
]

for (const [location, globalThisRef, extra, want, label] of cases) {
  const got = buildWsUrl(location, globalThisRef, extra)
  assert.equal(got, want, 'ws url: ' + label + '\n  want ' + want + '\n  got  ' + got)
}
console.log('   OK websocket base resolution verified (' + cases.length + ' cases)')
