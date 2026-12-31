import type { ViewerFile } from './types'

export const MAX_TEXT_BYTES = 2 * 1024 * 1024
export const weight = (name: string) => /\.(?:safetensors|gguf|ckpt|pth|pt|onnx)$/i.test(name)
export const MAX_FORMAT_CHARS = 256 * 1024
export type TextMode = 'source' | 'json' | 'markdown' | 'csv'
type Ending = '\n' | '\r\n' | '\r'
const endings = ['\n', '\r\n', '\r'] as const
const labels = ['LF', 'CRLF', 'CR']

/** A textarea exposes LF, while the storage boundary expects original line
 * endings and no BOM. Keep a compact map only for mixed files. */
export function readText(raw: string, fallback: Ending = '\n') {
  const counts = [0, 0, 0]
  let first = -1
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== '\n' && raw[i] !== '\r') continue
    const kind = raw[i] === '\n' ? 0 : raw[i + 1] === '\n' ? 1 : 2
    if (first < 0) first = kind
    counts[kind]++
    if (kind === 1) i++
  }
  const count = counts[0] + counts[1] + counts[2]
  const mixed = counts.filter(n => n > 0).length > 1
  const map = mixed ? new Uint8Array(count) : undefined
  if (map) {
    let line = 0
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === '\n') map[line++] = 0
      else if (raw[i] === '\r') {
        if (raw[i + 1] === '\n') { map[line++] = 1; i++ }
        else map[line++] = 2
      }
    }
  }
  const max = Math.max(...counts)
  const preferred = first < 0 ? endings.indexOf(fallback) : counts[first] === max ? first : counts.indexOf(max)
  return {
    text: counts[1] + counts[2] ? raw.replace(/\r\n?/g, '\n') : raw,
    eol: labels[preferred], preferred, map, mixed,
  }
}

export function restoreText(doc: ReturnType<typeof readText>, text: string) {
  if (!doc.map) return doc.preferred ? text.replaceAll('\n', endings[doc.preferred]) : text
  const old = doc.text
  const common = Math.min(old.length, text.length)
  let left = 0, right = 0, after = 0
  while (left < common && text[left] === old[left]) left++
  while (right < common - left && text[text.length - 1 - right] === old[old.length - 1 - right]) {
    if (text[text.length - 1 - right++] === '\n') after++
  }
  let count = 0
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') count++
  // Match unchanged prefix and suffix by content, retain existing separators
  // inside an edited block and give only new breaks the predominant ending.
  const oldBreaks = doc.map
  let pos = 0
  return text.replace(/\n/g, () => {
    const i = pos++
    if (i >= count - after) return endings[oldBreaks[oldBreaks.length - count + i]]
    return endings[i < oldBreaks.length - after ? oldBreaks[i] : doc.preferred]
  })
}

function encodedSize(text: string, encoding: ViewerFile['encoding']) {
  if (encoding === 'UTF-16 BE' || encoding === 'UTF-16 LE') return text.length * 2 + 2
  return new TextEncoder().encode(text).byteLength + (encoding === 'UTF-8 BOM' ? 3 : 0)
}

export function checkWrite(text: string, encoding: ViewerFile['encoding']) {
  if (/[\x00-\x07\x0e-\x1a\x1c-\x1f]|\p{Cs}/u.test(text)) {
    throw new Error('含有不可写入的控制字符或不完整的 Unicode 字符，请检查后保存。')
  }
  if ((!encoding || encoding === 'UTF-8') && text.startsWith('\uFEFF')) {
    throw new Error('首字符会改变文件编码，请移除开头的 BOM 标记。')
  }
  if (text.length > MAX_TEXT_BYTES || encodedSize(text, encoding) > MAX_TEXT_BYTES) {
    throw new Error('保存内容超过 2 MiB。请缩短内容或复制到外部编辑器。')
  }
}

export function displaySize(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return '大小未知'
  if (bytes < 1024) return bytes + ' B'
  const exp = Math.min(4, Math.floor(Math.log2(bytes) / 10))
  return Number((bytes / 1024 ** exp).toFixed(2)) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][exp]
}

export function modeFor(name: string): TextMode {
  if (/\.json$/i.test(name)) return 'json'
  if (/\.(md|markdown)$/i.test(name)) return 'markdown'
  if (/\.(csv|tsv)$/i.test(name)) return 'csv'
  return 'source'
}

export function lineIndex(text: string) {
  const blocks = [0]
  let count = 1
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '\n') continue
    if (count++ % 256 === 0) blocks.push(i + 1)
  }
  const locate = (offset: number) => {
    let low = 0, high = blocks.length
    while (low + 1 < high) {
      const mid = (low + high) >> 1
      if (blocks[mid] <= offset) low = mid
      else high = mid
    }
    let line = low * 256 + 1, start = blocks[low]
    for (let next = text.indexOf('\n', start); next >= 0 && next < offset; next = text.indexOf('\n', start)) {
      line++
      start = next + 1
    }
    return { line, column: offset - start + 1 }
  }
  function startOf(line: number) {
    const block = Math.floor((line - 1) / 256)
    let at = blocks[block]
    for (let i = block * 256 + 1; i < line; i++) at = text.indexOf('\n', at) + 1
    return at
  }
  return { count, locate, startOf }
}

/** Literal search. Use integer offsets, never a DOM node for every match. */
export function searchText(text: string, query: string) {
  if (!query) return new Uint32Array()
  const matches = new Uint32Array(Math.ceil(text.length / query.length))
  const regex = new RegExp(query.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'), 'giu')
  let total = 0, found
  while ((found = regex.exec(text))) matches[total++] = found.index
  return matches.subarray(0, total)
}

/** JSON.parse is strictly for validation. Re-serializing its result would
 * round large integer identifiers, collapse duplicate keys and reorder them. */
export function prettyJson(source: string) {
  if (source.length > MAX_FORMAT_CHARS) return null
  try { JSON.parse(source) } catch { return null }
  const pieces = source.match(/"(?:[^"\\]|\\.)*"|[{}\[\],:]|[^\s{}\[\],:"]+/g) ?? []
  let depth = 0, out = ''
  for (let i = 0; i < pieces.length; i++) {
    const token = pieces[i]
    if (token === '{' || token === '[') {
      out += token
      if (++depth > 64) return null
      if (pieces[i + 1] !== '}' && pieces[i + 1] !== ']') out += '\n' + '  '.repeat(depth)
    } else if (token === '}' || token === ']') {
      depth--
      if (pieces[i - 1] !== '{' && pieces[i - 1] !== '[') out += '\n' + '  '.repeat(depth)
      out += token
    } else if (token === ':') out += ': '
    else if (token === ',') out += ',\n' + '  '.repeat(depth)
    else out += token
    if (out.length > 1024 * 1024) return null
  }
  return out
}

export function parseTable(source: string, delimiter: ',' | '\t' = ',') {
  if (!source.length || source.length > MAX_FORMAT_CHARS) return null
  const rows: string[][] = []
  let cols = 0, i = 0, truncated = false
  while (i < source.length) {
    if (rows.length >= 250) { truncated = true; break }
    const row: string[] = []
    while (true) {
      if (row.length >= 64) return null
      let cell = ''
      if (source[i] === '"') {
        i++
        while (i < source.length) {
          if (source[i] === '"') {
            if (source[i + 1] !== '"') break
            i++
          }
          cell += source[i++]
        }
        if (source[i++] !== '"') return null
      } else {
        const start = i
        while (i < source.length && source[i] !== delimiter && source[i] !== '\n') i++
        cell = source.slice(start, i)
        if (cell.includes('"')) return null
      }
      row.push(cell)
      if (i === source.length) break
      if (source[i] === '\n') { i++; break }
      if (source[i++] !== delimiter) return null
    }
    cols = Math.max(cols, row.length)
    rows.push(row)
  }
  return { rows, cols, truncated }
}
