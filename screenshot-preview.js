// Offline PNG previews. Coordinates always refer to the original CSS viewport.
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const maxBytes = 32 * 1024 * 1024
const maxPixels = 12_000_000

export function checkPreview({ fullPage, points = [], grid, zoom = 1, shotId } = {}) {
  if (grid !== undefined && typeof grid !== 'boolean') throw Error('grid must be boolean')
  if (shotId !== undefined && (typeof shotId !== 'string' || !shotId)) throw Error('Invalid shotId')
  if (!Array.isArray(points) || points.length > 8 || points.some(p =>
    !Number.isFinite(p?.x) || !Number.isFinite(p?.y) || p.x < 0 || p.y < 0))
    throw Error('Expected up to 8 points with non-negative finite CSS x and y')
  if (![1, 2, 3, 4].includes(zoom) || (zoom > 1 && points.length !== 1))
    throw Error('zoom 2–4 requires exactly one point')
  if (fullPage && (shotId || grid || points.length)) throw Error('Use a viewport screenshot for coordinates')
}

// Only original bytes, never a user-supplied filename. Bind to the actual tab object.
export class ShotCache {
  entries = new Map()
  prune(session) {
    for (const [id, shot] of this.entries)
      if (shot.until <= Date.now() || shot.session === session) this.entries.delete(id)
  }
  put(session, tab, png, viewport, url) {
    this.prune()
    if (png.length > maxBytes) return
    const same = [...this.entries].filter(([, s]) => s.session === session)
    if (same.length >= 4) this.entries.delete(same[0][0])
    let bytes = png.length
    for (const s of this.entries.values()) bytes += s.png.length
    while (bytes > maxBytes || this.entries.size >= 32) {
      const [id, oldest] = this.entries.entries().next().value
      bytes -= oldest.png.length
      this.entries.delete(id)
    }
    const id = randomUUID()
    this.entries.set(id, { session, tab, png, viewport: { ...viewport }, url, until: Date.now() + 300_000 })
    return id
  }
  get(session, tab, id) {
    this.prune()
    const s = this.entries.get(id)
    if (!s || s.session !== session || s.tab !== tab) throw Error('Unknown, expired or different-tab shotId. Capture a fresh screenshot.')
    return s
  }
}

const ink = [13, 26, 46], white = [247, 252, 255]
const colors = [[255,99,76],[0,222,248],[255,215,51],[93,244,135],[255,142,230],[255,162,53],[181,163,255],[190,255,70]]
// Five rows of 3-bit glyphs. No font or window is needed on the host.
const digits = ['75557','26227','71747','71717','55711','74717','74757','71222','75757','75717']
const clamp = (x, high) => Math.max(0, Math.min(high, x))
export function pngSize(buf) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) throw Error('Expected PNG screenshot')
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

export function markScreenshot(png, viewport, { grid, points = [], zoom = 1 }) {
  const { width: w, height: h } = pngSize(png)
  const { width, height } = viewport
  if (!(width > 0 && height > 0)) throw Error('Missing measured viewport. Reload the browser extension.')
  if (points.some(p => p.x >= width || p.y >= height)) throw Error('Point outside CSS viewport ' + width + ' × ' + height)
  if (w * h > maxPixels) throw Error('Preview exceeds 12 MP. Reduce the viewport size.')
  const { PNG } = require('playwright-core/lib/utilsBundle')
  const image = PNG.sync.read(png)
  const sx = w / width, sy = h / height
  const left = zoom === 1 ? 0 : clamp(Math.round(points[0].x * sx - w / zoom / 2), Math.floor(w - w / zoom))
  const top = zoom === 1 ? 0 : clamp(Math.round(points[0].y * sy - h / zoom / 2), Math.floor(h - h / zoom))
  const X = x => Math.round((x * sx - left) * zoom)
  const Y = y => Math.round((y * sy - top) * zoom)
  const bounds = { x: left / sx, y: top / sy, width: width / zoom, height: height / zoom }
  const pixels = image.data
  if (zoom > 1) {
    const source = Buffer.from(pixels)
    for (let y = 0; y < h; y++) {
      const row = (top + Math.floor(y / zoom)) * w + left
      for (let x = 0; x < w; x++) {
        const i = 4 * (row + Math.floor(x / zoom))
        pixels.writeUInt32LE(source.readUInt32LE(i), 4 * (y * w + x))
      }
    }
  }
  const unit = Math.max(1, Math.round(Math.min(sx, sy)))
  function rect(x, y, dx, dy, rgb, alpha = 1) {
    for (let j = Math.max(0, y); j < Math.min(h, y + dy); j++)
      for (let i = Math.max(0, x); i < Math.min(w, x + dx); i++) {
        const k = (j * w + i) * 4
        for (let c = 0; c < 3; c++) pixels[k+c] += (rgb[c] - pixels[k+c]) * alpha
        pixels[k+3] = 255
      }
  }
  function label(value, x, y, scale, bg = ink, fg = white) {
    const text = String(value), dx = (4 * text.length + 1) * scale, dy = 7 * scale
    x = clamp(x, w - dx); y = clamp(y, h - dy)
    rect(x, y, dx, dy, bg, 0.92)
    for (let i = 0; i < text.length; i++)
      for (let j = 0; j < 5; j++) for (let k = 0; k < 3; k++)
        if (Number(digits[text[i]][j]) & (4 >> k))
          rect(x + (1 + i * 4 + k) * scale, y + (1 + j) * scale, scale, scale, fg)
  }
  const major = zoom >= 3 ? 20 : zoom === 2 || width < 600 ? 50 : width > 2500 ? 200 : 100
  const minor = zoom >= 3 ? 5 : zoom === 2 ? 10 : major / 2
  if (grid ?? zoom > 1) {
    for (const vertical of [true, false]) {
      const start = vertical ? bounds.x : bounds.y, span = vertical ? bounds.width : bounds.height
      for (let n = Math.ceil(start / minor) * minor; n < start + span; n += minor) {
        const pos = vertical ? X(n) : Y(n), bold = n % major === 0
        for (const [delta, color] of [[0,ink],[unit,white]])
          vertical ? rect(pos + delta,0,unit,h,color,bold ? 0.46 : 0.18)
                   : rect(0,pos + delta,w,unit,color,bold ? 0.46 : 0.18)
        if (!bold) continue
        const scale = 2 * unit
        if (vertical) for (const y of [0,h-7*scale]) label(n,pos+2*unit,y,scale)
        else if (pos >= 7*scale && pos < h-14*scale) for (const x of [0,w]) label(n,x,pos+2*unit,scale)
      }
    }
  }
  const marks = points.map(({x,y},i) => ({ x, y, number:i+1, px:clamp(X(x),w-1), py:clamp(Y(y),h-1) }))
  for (const {px:x,py:y,number} of marks) {
    const color = colors[number-1]
    for (const gap of [-14,4]) for (const [r,c] of [[unit,ink],[0,color]]) {
      rect(x+gap*unit,y-r,11*unit,unit+2*r,c)
      rect(x-r,y+gap*unit,unit+2*r,11*unit,c)
    }
    const scale = unit * 3
    const choices = [[9,-29],[-24,-29],[9,8],[-24,8]].map(([a,b])=>[clamp(x+a*unit,w-scale*5),clamp(y+b*unit,h-scale*7)])
    const [lx,ly] = choices.find(([a,b])=>marks.every(m=>m.px<a-2 || m.px>a+5*scale+2 || m.py<b-2 || m.py>b+7*scale+2)) || choices[0]
    label(number,lx,ly,scale,color,ink)
  }
  return { png: PNG.sync.write(image,{deflateLevel:3}), bounds, major, points: marks.map(({number,x,y})=>({number,x,y})) }
}
