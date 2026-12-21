/**
 * Origin policy for the AI browser's WebSocket upgrade route.
 *
 * Kept in its own module with no imports so the self-check can exercise it
 * without pulling in `ws` or the Playwright stack.
 */

/**
 * Is this upgrade request coming from a page we serve to the local user?
 *
 * Three accepted shapes:
 *  - no Origin at all: a non-browser client (the self-check, a probe);
 *  - a loopback host, whatever port: the Web UI on 127.0.0.1 / localhost;
 *  - `app:` / `dsh-app:` / `file:` / the literal `null` origin, which the Desktop
 *    shell's renderer sends — but ONLY when the Host header is still loopback,
 *    so a remote page cannot borrow the desktop's origin to reach this route.
 *
 * ponytail: one regex for loopback, no DNS resolution; the ceiling is a Host
 * header spoofed to loopback from a remote page, which the DSH web server's own
 * binding already prevents.
 *
 * @param {{ headers?: Record<string, string | string[] | undefined> }} req
 * @returns {boolean}
 */
export function isLocalOrigin(req) {
  const rawHost = req && req.headers ? req.headers.host : undefined
  const rawForwardedHost = req && req.headers ? req.headers['x-forwarded-host'] : undefined
  const rawOrigin = req && req.headers ? req.headers.origin : undefined
  const host = String(Array.isArray(rawHost) ? rawHost[0] || '' : rawHost || '').trim()
  const forwardedRaw = String(Array.isArray(rawForwardedHost) ? rawForwardedHost[0] || '' : rawForwardedHost || '')
  const forwardedHost = forwardedRaw.split(',')[0].trim()
  const origin = String(Array.isArray(rawOrigin) ? rawOrigin[0] || '' : rawOrigin || '').trim()
  if (!origin) return true
  const loopbackHost = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)
  if (origin === 'null') return loopbackHost
  try {
    const u = new URL(origin)
    if (u.host === host) return true
    if (loopbackHost && forwardedHost && u.host.toLowerCase() === forwardedHost.toLowerCase()) return true
    if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') return true
    if (
      u.protocol === 'app:' ||
      u.protocol === 'dsh-app:' ||
      u.protocol === 'file:' ||
      u.protocol === 'chrome-extension:' ||
      u.protocol === 'edge-extension:' ||
      u.protocol === 'moz-extension:' ||
      u.protocol === 'extension:'
    ) return loopbackHost
    return false
  } catch {
    return false
  }
}
