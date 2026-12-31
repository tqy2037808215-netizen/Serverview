import { useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { ListTree, Square } from 'lucide-react'
import type { Detail } from './processData'

export type ProcessAnchor = { x: number; y: number; detail: Detail }

export function ProcessMenu({ anchor, reason, open, close }: {
  anchor: ProcessAnchor
  reason: string
  open: (verify: boolean) => void
  close: (restore?: boolean) => void
}) {
  const root = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = root.current!
    const place = () => {
      node.style.left = Math.max(6, Math.min(innerWidth - node.offsetWidth - 6, anchor.x)) + 'px'
      node.style.top = Math.max(6, Math.min(innerHeight - node.offsetHeight - 6, anchor.y)) + 'px'
    }
    const outside = (e: Event) => { if (!node.contains(e.target as Node)) close() }
    const blur = () => close(true)
    place()
    node.querySelector('button')?.focus({ preventScroll: true })
    const observer = new ResizeObserver(place)
    observer.observe(node)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside, true)
    // Revealing the keyboard-selected row queues a scroll event, often
    // delivered after a native menu request. Dismiss on a new gesture, not that event.
    document.addEventListener('wheel', outside, { capture: true, passive: true })
    window.addEventListener('resize', place)
    window.addEventListener('blur', blur)
    return () => {
      observer.disconnect()
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside, true)
      document.removeEventListener('wheel', outside, true)
      window.removeEventListener('resize', place)
      window.removeEventListener('blur', blur)
    }
  }, [anchor, close])
  useLayoutEffect(() => {
    if (reason && (document.activeElement === document.body || document.activeElement?.matches(':disabled'))) {
      root.current?.querySelector('button')?.focus({ preventScroll: true })
    }
  }, [reason])

  return createPortal(<div className="lp-menu panel" ref={root} role="menu" aria-label="进程操作"
    onContextMenu={e => e.preventDefault()} onKeyDown={e => {
      e.stopPropagation()
      if (e.nativeEvent.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape' || e.key === 'Tab') {
        e.preventDefault()
        close(true)
        return
      }
      if (e.key === 'Enter' || e.key === ' ') {
        if (e.repeat) e.preventDefault()
        return
      }
      const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')]
      const i = buttons.indexOf(document.activeElement as HTMLButtonElement)
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 :
        e.key === 'ArrowDown' ? (i + 1) % buttons.length : e.key === 'ArrowUp' ? (i + buttons.length - 1) % buttons.length : null
      if (next === null) return
      e.preventDefault()
      buttons[next]?.focus()
    }}>
    <div>PID {anchor.detail.selected.pid} · GPU {anchor.detail.selected.gpu}</div>
    <button role="menuitem" type="button" onClick={() => open(false)}><ListTree size={15} />进程详情</button>
    <button role="menuitem" type="button" disabled={!!reason} className="lp-danger" title={reason || '结束前需先核对身份'}
      onClick={e => { if (e.detail <= 1) open(true) }}><Square size={14} />结束进程</button>
    {reason && <small>{reason}</small>}
  </div>, document.body)
}
