// No URL is ever assigned to an element. Validate raster headers first, then
// pass only bounded local bytes to the browser's static bitmap decoder.
export const MAX_IMAGE_BYTES = 12 * 1024 * 1024
export const MAX_PIXELS = 24_000_000
const maxEdge = 32_768
type Dimensions = { width: number; height: number; end?: number }

function jpeg(view: DataView): Dimensions | null {
  if (view.getUint16(0) !== 0xffd8) return null
  let i = 2
  while (i < view.byteLength - 4 && view.getUint8(i) === 255) {
    while (view.getUint8(i) === 255) i++
    const marker = view.getUint8(i++)
    if (marker === 0xda || marker === 0xd9) break
    const length = view.getUint16(i)
    if (length < 2 || i + length > view.byteLength) return null
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return length >= 8 ? { width: view.getUint16(i + 5), height: view.getUint16(i + 3) } : null
    }
    i += length
  }
  return null
}

function gif(view: DataView): Dimensions | null {
  const width = view.getUint16(6, true), height = view.getUint16(8, true)
  const palette = (packed: number) => packed & 128 ? 3 * (2 << (packed & 7)) : 0
  let i = 13 + palette(view.getUint8(10))
  const blocks = () => {
    let length
    do {
      length = view.getUint8(i++)
      i += length
    } while (length)
  }
  while (i < view.byteLength) {
    const tag = view.getUint8(i++)
    if (tag === 0x21) { i++; blocks(); continue }
    if (tag !== 0x2c) return null
    const w = view.getUint16(i + 4, true), h = view.getUint16(i + 6, true)
    if (!w || !h || view.getUint16(i, true) + w > width || view.getUint16(i + 2, true) + h > height) return null
    i += 9 + palette(view.getUint8(i + 8)) + 1
    blocks()
    return { width, height, end: i } // discard any later animation frames
  }
  return null
}

function webp(view: DataView, raw: string): Dimensions | null {
  if (raw.slice(0, 4) !== 'RIFF' || raw.slice(8, 12) !== 'WEBP' || view.getUint32(4, true) + 8 !== raw.length) return null
  let outer: Dimensions | null = null
  for (let at = 12; at + 8 <= raw.length;) {
    const type = raw.slice(at, at + 4)
    const n = view.getUint32(at + 4, true)
    const start = at + 8
    if (start + n > raw.length) return null
    let image: Dimensions | null = null
    if (type === 'VP8X') {
      if (n < 10 || outer || view.getUint8(start) & 2) return null
      const dim = (i: number) => 1 + view.getUint16(i, true) + view.getUint8(i + 2) * 65536
      outer = { width: dim(start + 4), height: dim(start + 7) }
    } else if (type === 'VP8 ') {
      if (n < 10 || raw.slice(start + 3, start + 6) !== '\x9d\x01\x2a') return null
      image = { width: view.getUint16(start + 6, true) & 0x3fff, height: view.getUint16(start + 8, true) & 0x3fff }
    } else if (type === 'VP8L') {
      if (n < 5 || view.getUint8(start) !== 0x2f) return null
      const bits = view.getUint32(start + 1, true)
      image = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
    if (image) {
      if (outer && (outer.width !== image.width || outer.height !== image.height)) return null
      return image
    }
    at = start + n + (n & 1)
  }
  return null
}

export function safeRaster(url: string) {
  if (url.length > MAX_IMAGE_BYTES * 4 / 3 + 64) return null
  const header = /^data:image\/(png|jpeg|gif|webp);base64,/i.exec(url)
  if (!header) return null
  const type = header[1].toLowerCase()
  try {
    const raw = atob(url.slice(header[0].length))
    if (raw.length < 13 || raw.length > MAX_IMAGE_BYTES) return null
    const data = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i)
    const view = new DataView(data.buffer)
    let shape: Dimensions | null = null
    if (type === 'png' && raw.startsWith('\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR')) {
      shape = { width: view.getUint32(16), height: view.getUint32(20) }
    } else if (type === 'gif' && /^GIF8[79]a/.test(raw)) shape = gif(view)
    else if (type === 'jpeg') shape = jpeg(view)
    else if (type === 'webp') shape = webp(view, raw)
    if (!shape) return null
    const { width, height, end } = shape
    if (!width || !height || width > maxEdge || height > maxEdge || width * height > MAX_PIXELS) return null
    const bytes = end ? [data.subarray(0, end), new Uint8Array([0x3b])] : [data]
    return { type, width, height, blob: new Blob(bytes, { type: 'image/' + type }) }
  } catch { return null }
}
