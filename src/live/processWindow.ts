import { useLayoutEffect, useRef, useState } from 'react'
import type { Row } from './processData'

// Rows use single-line cells, with a separate two-line layout in narrow
// panels. Measure the actual CSS height rather than assuming a DPI or density.
const batch = 10
const windowThreshold = 80

export function useProcessWindow(rows: Row[], scope: string, shown: boolean, cursor: string) {
  const list = useRef<HTMLDivElement>(null)
  const reading = useRef({ scope, key: '', fraction: 0 })
  const focused = useRef<{ key: string; slot: number } | null>(null)
  const [height, setHeight] = useState(42)
  const [band, setBand] = useState(0)
  const [visible, setVisible] = useState(18)
  const large = rows.length > windowThreshold

  function rememberFocus(el: HTMLElement) {
    const row = document.activeElement
    focused.current = null
    if (!(row instanceof HTMLElement) || !row.dataset.process || !el.contains(row)) return
    const box = row.getBoundingClientRect()
    const head = el.firstElementChild!.getBoundingClientRect()
    if (box.top >= head.bottom - 1 && box.bottom <= el.getBoundingClientRect().bottom + 1) {
      focused.current = { key: row.dataset.process, slot: (box.top - head.bottom) / box.height }
    }
  }

  function record(el: HTMLElement) {
    if (!el.clientHeight) return
    const offset = Math.max(0, el.scrollTop / height)
    reading.current = { scope, key: offset ? rows[Math.floor(offset)]?.key || '' : '', fraction: offset % 1 }
    rememberFocus(el)
    if (large) setBand(Math.floor(offset / batch))
  }

  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    if (scope !== reading.current.scope) {
      reading.current = { scope, key: '', fraction: 0 }
      focused.current = null
      el.scrollTop = 0
    }
    const first = el.querySelector<HTMLElement>('.mon-proc-row')
    if (!first) return
    const measure = () => {
      const size = first.getBoundingClientRect().height
      if (!size || !el.clientHeight) return
      // Recalculate the full spacer height before restoring an anchor
      // near the tail. Otherwise the browser clamps to the old maximum.
      if (size !== height) { setHeight(size); return }
      if (large) setVisible(Math.ceil(el.clientHeight / size))
      const { key, fraction } = reading.current
      const index = key ? rows.findIndex(row => row.key === key) : -1
      let next = index >= 0 ? (index + fraction) * size : el.scrollTop
      // Resorting by memory can move a focused PID by hundreds of rows.
      // Keep a visible keyboard target in the same slot. Scrolling away or
      // moving focus to the filter or a dialog leaves the reading anchor in charge.
      const previous = focused.current
      const active = document.activeElement
      if (previous && active instanceof HTMLElement && el.contains(active) && active.dataset.process === previous.key) {
        const position = Number(active.dataset.index)
        const room = el.clientHeight - el.firstElementChild!.getBoundingClientRect().height
        if (position * size < next - 1 || (position + 1) * size > next + room + 1) {
          const slot = Math.max(0, Math.min(previous.slot, room / size - 1))
          next = (position - slot) * size
        }
      }
      if (Math.abs(next - el.scrollTop) > .5) el.scrollTop = next
      record(el)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    observer.observe(first)
    return () => observer.disconnect()
  }, [rows, scope, shown, height])

  const indices: number[] = []
  const low = Math.max(0, (band - 1) * batch)
  const high = (band + 2) * batch + visible
  // Pin both endpoints for measurement and Home/End, and the roving
  // focus target while a dialog, menu or wheel scroll is active.
  for (let i = 0; i < rows.length; i++) {
    if (!large || i === 0 || i === rows.length - 1 || rows[i].key === cursor || (i >= low && i < high))
      indices.push(i)
  }
  return { list, record, rememberFocus, height, indices }
}
