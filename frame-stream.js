// One stream per sidebar socket. Browser and server count binary messages in
// WebSocket order, so the wire payload stays a plain JPEG. Text never consumes
// a frame credit. Legacy peers only get local socket backpressure.
export function createFrameStream(ws, { maxFps, ack, timeoutMs = 15000 }) {
  const interval = Math.ceil(1000 / maxFps)
  let latest = null
  let nextAt = 0
  let sequence = 0
  let inFlight = 0
  let wake, deadline

  function discard() {
    latest = null
    clearTimeout(wake)
    wake = null
  }

  ws.once('close', () => {
    discard()
    clearTimeout(deadline)
  })

  function received(id) {
    if (!inFlight || id !== inFlight) return
    clearTimeout(deadline)
    inFlight = 0
    pump()
  }

  function pump() {
    if (!latest || inFlight || wake || ws.readyState !== 1) return
    const wait = Math.max(nextAt - performance.now(), ws.bufferedAmount ? 16 : 0)
    if (wait > 0) {
      wake = setTimeout(() => { wake = null; pump() }, Math.ceil(wait))
      return
    }
    const buf = latest
    latest = null
    const id = ++sequence
    inFlight = id
    nextAt = performance.now() + interval
    // Never add a retry to a stalled socket: the new connection replays only
    // the most recent frame from the same tab.
    deadline = setTimeout(() => ws.terminate(), timeoutMs)
    ws.send(buf, { binary: true }, err => {
      if (err) ws.terminate()
      else if (!ack) received(id)
    })
  }

  return {
    offer(buf) {
      if (ws.readyState !== 1) return
      latest = buf
      pump()
    },
    received,
    discard
  }
}
