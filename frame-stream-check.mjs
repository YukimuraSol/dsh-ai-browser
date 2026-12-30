import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { createFrameStream } from './frame-stream.js'

function viewer(options = {}) {
  const ws = new EventEmitter()
  const seen = []
  Object.assign(ws, {
    bufferedAmount: 0, readyState: 1,
    send(buf, opts, callback) {
      assert.equal(opts.binary, true)
      seen.push(buf)
      queueMicrotask(() => callback())
    },
    terminate() { ws.readyState = 3; ws.emit('close') }
  })
  return { ws, seen, ...createFrameStream(ws, { maxFps: 30, ack: true, ...options }) }
}

const fast = viewer(), slow = viewer()
for (let n = 1; n <= 96; n++) {
  fast.offer(n)
  slow.offer(n)
  if (n % 24 === 0) {
    fast.received(fast.seen.length)
    await sleep(45)
  }
}
assert.equal(fast.seen.at(-1), 96)
assert.ok(fast.seen.length >= 4)
assert.deepEqual(slow.seen, [1])
slow.received(0)
slow.received(2)
assert.deepEqual(slow.seen, [1])
slow.received(1)
assert.deepEqual(slow.seen, [1,96])
slow.offer(97)
slow.received(1)
await sleep(50)
assert.equal(slow.seen.length, 2)
slow.discard()
slow.received(2)
assert.equal(slow.seen.length, 2)
slow.offer(98)
assert.equal(slow.seen.at(-1), 98)
fast.ws.terminate()
slow.ws.terminate()

const stalled = viewer({ timeoutMs: 50 })
stalled.offer(1)
stalled.offer(2)
await sleep(100)
assert.equal(stalled.ws.readyState, 3)
assert.deepEqual(stalled.seen, [1])
const legacy = viewer({ ack: false })
legacy.ws.bufferedAmount = 1000
legacy.offer(10)
legacy.offer(11)
assert.deepEqual(legacy.seen, [])
legacy.ws.bufferedAmount = 0
await sleep(40)
assert.deepEqual(legacy.seen, [11])
legacy.offer(12)
legacy.offer(13)
await sleep(60)
assert.equal(legacy.seen.at(-1), 13)
legacy.ws.terminate()
console.log('PASS per-viewer isolation, final frame, stale ACK, hide, timeout, legacy socket pressure')
