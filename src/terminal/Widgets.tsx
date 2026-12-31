import { useLayoutEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'

export type MenuItem = {
  text: string
  icon?: ReactNode
  disabled?: boolean
  danger?: boolean
  run(): void
}

export function Menu({ x, y, items, close }: {
  x: number; y: number; items: (MenuItem | null)[]; close: (restore?: boolean) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = ref.current!
    function fit() {
      element.style.left = Math.max(8, Math.min(x, innerWidth - element.offsetWidth - 8)) + 'px'
      element.style.top = Math.max(8, Math.min(y, innerHeight - element.offsetHeight - 8)) + 'px'
    }
    function outside(e: Event) {
      if (!element.contains(e.target as Node) && !(e.target as Element).closest?.('[data-term-toggle]')) close()
    }
    function blur() { close() }
    fit()
    element.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true })
    window.addEventListener('resize', fit)
    window.addEventListener('blur', blur)
    document.addEventListener('pointerdown', outside, true)
    return () => {
      window.removeEventListener('resize', fit)
      window.removeEventListener('blur', blur)
      document.removeEventListener('pointerdown', outside, true)
    }
  }, [x, y])
  return createPortal(
    <div ref={ref} data-terminal className="term-menu" role="menu" aria-label="终端操作"
      onContextMenu={e => e.preventDefault()}
      onKeyDown={e => {
        if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); close(true); return }
        const buttons = Array.from(ref.current!.querySelectorAll('button:enabled')) as HTMLButtonElement[]
        const from = buttons.findIndex(b => b === document.activeElement)
        let to = from
        if (e.key === 'ArrowDown') to++
        else if (e.key === 'ArrowUp') to--
        else if (e.key === 'Home') to = 0
        else if (e.key === 'End') to = buttons.length - 1
        else return
        e.preventDefault()
        buttons[(to + buttons.length) % buttons.length]?.focus()
      }}>
      {items.map((item, i) => item
        ? <button key={item.text} role="menuitem" className={item.danger ? 'term-error' : ''}
            disabled={item.disabled} onClick={() => { close(); item.run() }}>
            {item.icon}<span>{item.text}</span>
          </button>
        : <hr key={i} />)}
    </div>,
    document.body,
  )
}

export function Divider({ columns, ratio, min, onChange }: {
  columns: boolean; ratio: number; min: number; onChange: (n: number) => void
}) {
  const set = (n: number) => onChange(Math.max(min, Math.min(1 - min, n)))
  return <div role="separator" tabIndex={0} aria-label="调整分屏比例" aria-orientation={columns ? 'vertical' : 'horizontal'}
    aria-valuemin={Math.round(min * 100)} aria-valuemax={Math.round((1 - min) * 100)} aria-valuenow={Math.round(ratio * 100)}
    className="term-divider" title="拖动调整分屏，双击恢复等分"
    onPointerDown={e => {
      if (e.button !== 0) return
      e.preventDefault()
      e.currentTarget.setPointerCapture(e.pointerId)
    }}
    onPointerMove={e => {
      const divider = e.currentTarget
      if (!divider.hasPointerCapture(e.pointerId)) return
      const rect = divider.parentElement!.getBoundingClientRect()
      const gap = columns ? divider.offsetWidth : divider.offsetHeight
      const cursor = columns ? e.clientX - rect.left : e.clientY - rect.top
      set((cursor - gap / 2) / Math.max(1, (columns ? rect.width : rect.height) - gap))
    }}
    onDoubleClick={() => set(.5)}
    onKeyDown={e => {
      if (e.key === 'Home' || e.key === 'Enter') set(.5)
      else if (e.key === (columns ? 'ArrowLeft' : 'ArrowUp')) set(ratio - .05)
      else if (e.key === (columns ? 'ArrowRight' : 'ArrowDown')) set(ratio + .05)
      else return
      e.preventDefault()
    }}
  />
}
