import { useCallback, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { Link2 } from 'lucide-react'
import { FileGlyph, FileName } from '../../files/controls'
import { displaySize } from '../../viewer/content'
import { modified } from '../../viewer/Preview'
import type { FileItem } from '../types'

type Hint = { item: FileItem; path: string; host: string; anchor: HTMLElement; x: number }

// Hovering never reads file contents. Only metadata already in this directory
// is shown, and only while the originating row still has the pointer.
export function useFileHint(enabled: boolean, rows: FileItem[], host: string) {
  const [hint, show] = useState<Hint | null>(null)
  const timer = useRef(0)
  const clear = useCallback(() => {
    window.clearTimeout(timer.current)
    show(null)
  }, [])
  useLayoutEffect(() => {
    clear()
    return () => window.clearTimeout(timer.current)
  }, [enabled, rows, host, clear])
  function enter(event: PointerEvent<HTMLDivElement>, item: FileItem, path: string) {
    if (!enabled || event.pointerType !== 'mouse' || event.buttons) return
    clear()
    const anchor = event.currentTarget
    const x = event.clientX
    timer.current = window.setTimeout(() => {
      if (!anchor.isConnected || !anchor.matches(':hover') || !anchor.clientWidth ||
        document.querySelector('dialog[open],[role=menu]')) return
      show({ item, path, host, anchor, x })
    }, 550)
  }
  return { enter, clear, content: enabled && hint && <FileHint hint={hint} close={clear} /> }
}

function FileHint({ hint, close }: { hint: Hint; close: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current!
    const row = hint.anchor.closest('[role=option]')?.getBoundingClientRect() ?? hint.anchor.getBoundingClientRect()
    const top = row.bottom + el.offsetHeight + 14 <= innerHeight ? row.bottom + 5 : row.top - el.offsetHeight - 5
    el.style.left = Math.max(8, Math.min(hint.x + 10, innerWidth - el.offsetWidth - 8)) + 'px'
    el.style.top = Math.max(8, Math.min(top, innerHeight - el.offsetHeight - 8)) + 'px'
    const events = ['resize', 'scroll', 'keydown', 'pointerdown', 'blur'] as const
    for (const event of events) window.addEventListener(event, close, true)
    return () => { for (const event of events) window.removeEventListener(event, close, true) }
  }, [hint, close])
  const { item, host, path } = hint
  return createPortal(<div ref={ref} className="rf-hint panel" role="tooltip">
    <div>{item.kind === 'link' ? <Link2 size={17} /> : <FileGlyph entry={{ name: item.name, kind: item.kind }} size={17} />}
      <FileName name={item.name} directory={item.kind === 'dir'} /></div>
    <span>{item.kind === 'dir' ? '文件夹' : item.kind === 'link' ? '链接' : displaySize(item.bytes)}
      {item.mtime > 0 && ' · ' + modified(item.mtime)}</span>
    <code dir="ltr"><span>{path}</span></code>
    <small>{host}</small>
  </div>, document.body)
}
