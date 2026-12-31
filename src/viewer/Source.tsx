import { useLayoutEffect, useRef } from 'react'
import type { RefObject } from 'react'
import { lineIndex, MAX_TEXT_BYTES } from './content'

type Index = ReturnType<typeof lineIndex>

// Render only the visible gutter. An input containing a million newlines still
// uses one text node for its line numbers and one native editing surface.
function contentWidth(field: HTMLTextAreaElement) {
  const style = getComputedStyle(field)
  return field.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
}

function coordinates(mirror: HTMLElement) {
  const bounds = mirror.getBoundingClientRect()
  const range = document.createRange()
  const node = mirror.firstChild as Text
  return (offset: number) => {
    // Input events can arrive just before React commits the next mirror.
    offset = Math.min(offset, node.length - 1)
    range.setStart(node, offset)
    range.setEnd(node, offset + 1)
    const rect = range.getBoundingClientRect()
    return { x: rect.left - bounds.left, y: rect.top - bounds.top }
  }
}

// Native layout measures tabs, CJK characters and fallback fonts. A trailing
// space gives the final caret a measurable glyph, even at end of document.
type Columns = { caret: number; anchor: number }
function columns(field: HTMLTextAreaElement, offset: number, column: number, anchor = offset, font?: number): Columns {
  if (column === 1 && anchor === offset) return { caret: 0, anchor: 0 }
  const start = offset - column + 1
  const measure = document.createElement('pre')
  measure.className = 'fv-mirror'
  if (font) measure.style.fontSize = font + 'px'
  measure.textContent = field.value.slice(start, Math.max(offset, anchor)) + ' '
  field.parentElement!.append(measure)
  try {
    const at = coordinates(measure)
    const caret = at(column - 1).x
    return { caret, anchor: anchor === offset ? caret : at(anchor - start).x }
  }
  finally { measure.remove() }
}

// Pin a logical row across external resizes, toolbar changes and maximizing. In
// wrap mode the same scrollTop can identify a completely different part of
// a long line, so keep one character on that row, plus a visible caret.
export type Reading = {
  left: number; row: number; offset?: number
  width: number; height: number; shownTop: number; shownLeft: number
  caret: number; anchor: number; visible: boolean; bottom: boolean
  horizontal?: { font: number; width: number; inset: number; measured?: Map<number, Columns> }
}

function activeEnd(el: HTMLTextAreaElement) {
  return el.selectionDirection === 'backward' ? el.selectionStart : el.selectionEnd
}

export function markReading(el: HTMLTextAreaElement, prior: Reading | null, index: Index): Reading {
  const caret = activeEnd(el)
  const anchor = el.selectionStart === caret ? el.selectionEnd : el.selectionStart
  if (prior && prior.shownTop === el.scrollTop && prior.shownLeft === el.scrollLeft &&
      prior.caret === caret && prior.anchor === anchor) return prior
  const top = el.scrollTop
  const left = el.scrollLeft
  const style = getComputedStyle(el)
  const height = parseFloat(style.lineHeight)
  const result: Reading = {
    left, row: top / height, shownTop: top, shownLeft: left, caret, anchor,
    width: el.clientWidth, height: el.clientHeight, visible: false,
    bottom: top > 0 && el.scrollHeight - top - el.clientHeight < 2,
  }
  const mirror = el.parentElement?.querySelector<HTMLElement>('.fv-mirror')
  let caretRow = index.locate(caret).line - 1
  if (mirror?.firstChild) {
    mirror.style.width = contentWidth(el) + 'px'
    const measure = coordinates(mirror)
    caretRow = Math.round(measure(caret).y / height)
    const row = Math.floor(result.row)
    let low = 0, high = el.textLength
    while (low < high) {
      const mid = (low + high) >> 1
      if (Math.round(measure(mid).y / height) < row) low = mid + 1
      else high = mid
    }
    result.offset = low
  } else result.horizontal = {
    font: parseFloat(style.fontSize), width: el.clientWidth, inset: parseFloat(style.paddingLeft),
  }
  const y = caretRow * height + parseFloat(style.paddingTop)
  result.visible = y + height > top && y < top + el.clientHeight
  return result
}

function selectionLeft(el: HTMLTextAreaElement, reading: Reading, index: Index) {
  const original = reading.horizontal
  if (!original || el.scrollWidth <= el.clientWidth) return reading.left
  // A font-size ratio accumulates an error of many glyphs on long lines.
  // Measure the two ends once per size, never while scrolling.
  const cache = original.measured ??= new Map<number, Columns>()
  const measure = (font: number) => {
    let result = cache.get(font)
    if (!result) {
      const { caret, anchor } = reading
      const { line, column } = index.locate(caret)
      const single = anchor !== caret && index.locate(anchor).line === line
      result = columns(el, caret, column, single ? anchor : caret, font)
      cache.set(font, result)
    }
    return result
  }
  const visible = (x: number) => x + original.inset >= reading.left - 1 &&
    x + original.inset <= reading.left + original.width + 1
  const before = measure(original.font)
  if (!visible(before.caret)) return reading.left
  const now = measure(parseFloat(getComputedStyle(el).fontSize))
  const room = contentWidth(el)
  const anchor = visible(before.anchor) && Math.abs(now.anchor - now.caret) <= room ? now.anchor : now.caret
  const aligned = reading.left + now.caret - before.caret
  return Math.min(now.caret, anchor, Math.max(aligned, Math.max(now.caret, anchor) - room))
}

export function restoreReading(el: HTMLTextAreaElement, reading: Reading, index: Index) {
  const style = getComputedStyle(el)
  const height = parseFloat(style.lineHeight)
  const mirror = el.parentElement?.querySelector<HTMLElement>('.fv-mirror')
  const caret = activeEnd(el)
  let top = reading.row * height
  let left = reading.left
  let caretRow = index.locate(caret).line - 1
  if (mirror?.firstChild && reading.offset !== undefined) {
    mirror.style.width = contentWidth(el) + 'px'
    const measure = coordinates(mirror)
    const at = measure(Math.min(reading.offset, el.textLength))
    top = (Math.round(at.y / height) + reading.row % 1) * height
    caretRow = Math.round(measure(caret).y / height)
  }
  if (reading.bottom) top = el.scrollHeight - el.clientHeight
  if (reading.visible && reading.caret === caret) {
    const y = caretRow * height + parseFloat(style.paddingTop)
    top = Math.min(y, Math.max(top, y + height - el.clientHeight))
    left = selectionLeft(el, reading, index)
  }
  el.scrollTop = top
  el.scrollLeft = left
  // A taller viewport may clamp the requested position. As long as the
  // reader hasn't scrolled since then, restoring should undo that clamp.
  reading.shownTop = el.scrollTop
  reading.shownLeft = el.scrollLeft
  reading.width = el.clientWidth
  reading.height = el.clientHeight
}

function updateReading(field: HTMLTextAreaElement, gutter: HTMLElement, index: Index, mirror: HTMLElement | null,
  reading: RefObject<Reading | null>, resizing: boolean) {
  if (!field.clientHeight || !field.clientWidth) return
  const previous = reading.current
  if (previous && (previous.width !== field.clientWidth || previous.height !== field.clientHeight)) {
    // The browser may dispatch scroll first while clamping the old position.
    // Don't confuse that with an intentional scroll before ResizeObserver.
    if (!resizing) return
    restoreReading(field, previous, index)
  }
  if (resizing || previous?.shownTop !== field.scrollTop) paintNumbers(field, gutter, index, mirror)
  reading.current = markReading(field, previous, index)
}

function paintNumbers(field: HTMLTextAreaElement, gutter: HTMLElement, index: Index, mirror: HTMLElement | null) {
  if (!field.clientHeight) return
  const style = getComputedStyle(field)
  const row = parseFloat(style.lineHeight)
  const start = Math.floor(field.scrollTop / row)
  const end = start + Math.ceil(field.clientHeight / row) + 1
  const offset = parseFloat(style.paddingTop) + start * row - field.scrollTop
  gutter.style.transform = 'translateY(' + offset + 'px)'
  const numbers: string[] = []
  if (mirror && mirror.firstChild) {
    mirror.style.width = contentWidth(field) + 'px'
    const measure = coordinates(mirror)
    const rowAt = (line: number) => Math.round(measure(index.startOf(line)).y / row)
    let low = 1, high = index.count + 1
    while (low < high) {
      const mid = (low + high) >> 1
      if (rowAt(mid) < start) low = mid + 1
      else high = mid
    }
    for (let i = low; i <= index.count; i++) {
      const physical = rowAt(i)
      if (physical >= end) break
      numbers[physical - start] = String(i)
    }
  } else {
    for (let i = start; i < Math.min(index.count, end); i++) numbers.push(String(i + 1))
  }
  const value = numbers.join('\n')
  if (gutter.textContent !== value) gutter.textContent = value
}

export function reveal(field: HTMLTextAreaElement, index: Index, offset: number, length: number) {
  field.setSelectionRange(offset, offset + length)
  const { line, column } = index.locate(offset)
  const style = getComputedStyle(field)
  const height = parseFloat(style.lineHeight)
  const mirror = field.parentElement?.querySelector<HTMLElement>('.fv-mirror')
  if (mirror?.firstChild) {
    mirror.style.width = contentWidth(field) + 'px'
    field.scrollTop = Math.max(0, coordinates(mirror)(offset).y - field.clientHeight / 3)
    return
  }
  field.scrollTop = Math.max(0, (line - 1) * height - field.clientHeight / 3)
  if (column === 1) { field.scrollLeft = 0; return }
  if (field.scrollWidth <= field.clientWidth) return
  field.scrollLeft = Math.max(0, columns(field, offset, column).caret - field.clientWidth / 3)
}

type SourceProps = {
  field: RefObject<HTMLTextAreaElement | null>
  reading: RefObject<Reading | null>
  value: string
  index: Index
  visible: boolean
  wrap: boolean
  editing: boolean
  busy: boolean
  onChange: (text: string) => void
  onCursor: (position: string) => void
  onError: (message: string) => void
}

export function Source({ field, reading, value, index, visible, editing, busy, wrap, onChange, onCursor, onError }: SourceProps) {
  const gutter = useRef<HTMLPreElement>(null)
  const mirror = useRef<HTMLPreElement>(null)
  useLayoutEffect(() => {
    if (!visible || !field.current || !gutter.current) return
    reading.current = null
    paintNumbers(field.current, gutter.current, index, mirror.current)
    const paint = updateReading.bind(null, field.current, gutter.current, index, mirror.current, reading, true)
    const observer = new ResizeObserver(paint)
    observer.observe(field.current)
    return observer.disconnect.bind(observer)
  }, [visible, field, reading, index, wrap])
  return <div className={'fv-source' + (editing ? ' is-editing' : '')} hidden={!visible}>
    <div className="fv-rail" aria-hidden="true" style={{ width: Math.max(4, String(index.count).length + 2) + 'ch' }}>
      <pre ref={gutter} />
    </div>
    {wrap && <pre ref={mirror} className="fv-mirror is-wrapped" aria-hidden="true">{value + '\u200b'}</pre>}
    <textarea ref={field} wrap={wrap ? 'soft' : 'off'} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
      readOnly={!editing || busy} value={value} aria-label={editing ? '文本编辑区' : '文件原文'}
      placeholder={editing ? '在这里输入内容' : '空文件'}
      onChange={event => onChange(event.currentTarget.value)}
      onScroll={e => { if (gutter.current) updateReading(e.currentTarget, gutter.current, index, mirror.current, reading, false) }}
      onSelect={e => {
        const { line, column } = index.locate(e.currentTarget.selectionEnd)
        onCursor('行 ' + line + '，列 ' + column)
        if (gutter.current) updateReading(e.currentTarget, gutter.current, index, mirror.current, reading, false)
      }}
      onPaste={event => {
        const field = event.currentTarget
        const pasted = event.clipboardData.getData('text/plain')
        if (pasted.length + value.length - field.selectionEnd + field.selectionStart > MAX_TEXT_BYTES) {
          event.preventDefault()
          onError('粘贴内容过长，请分段编辑。')
        }
      }}
    />
  </div>
}
