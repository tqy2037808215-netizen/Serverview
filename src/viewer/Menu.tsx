import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'

export type ViewerAction = {
  label: string
  icon: ReactNode
  disabled?: boolean
  onClick: () => void
}

export function ViewerMenu({ x, y, actions, close, stable = false }: {
  x: number; y: number; actions: (ViewerAction | null)[]; close: (restore?: boolean) => void; stable?: boolean
}) {
  const menu = useRef<HTMLDivElement>(null)
  // Keep a directory menu's original geometry and keyboard target during
  // a background refresh. Always invoke the current action, never a stale
  // callback retained from when the menu was opened.
  const [opened] = useState(() => actions.map(a => a && { label: a.label, icon: a.icon }))
  const order = stable ? opened : actions
  useLayoutEffect(() => {
    const el = menu.current!
    function place() {
      el.style.left = Math.max(8, Math.min(x, innerWidth - el.offsetWidth - 8)) + 'px'
      el.style.top = Math.max(8, Math.min(y, innerHeight - el.offsetHeight - 8)) + 'px'
    }
    function outside(e: Event) {
      if (!el.contains(e.target as Node) && !(e.target as HTMLElement).closest?.('[data-viewer-menu]')) close()
    }
    place()
    el.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true })
    window.addEventListener('resize', place)
    document.addEventListener('pointerdown', outside, true)
    return () => {
      window.removeEventListener('resize', place)
      document.removeEventListener('pointerdown', outside, true)
    }
  }, [x, y])
  return <div className="fv-menu panel" role="menu" aria-label="文件查看操作" ref={menu}
    onKeyDown={event => {
      if (event.key === 'Escape' || event.key === 'Tab') {
        event.preventDefault()
        event.stopPropagation()
        close(true)
        return
      }
      const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled:not([aria-disabled=true])')]
      const index = buttons.findIndex(el => el === document.activeElement)
      let position
      if (event.key === 'ArrowUp') position = index - 1
      else if (event.key === 'ArrowDown') position = index + 1
      else if (event.key === 'Home') position = 0
      else if (event.key === 'End') position = buttons.length - 1
      else return
      event.preventDefault()
      buttons[(position + buttons.length) % buttons.length]?.focus()
    }}>
    {order.map((entry, i) => {
      if (!entry) return <hr key={i} />
      const live = stable ? actions.find(a => a?.label === entry.label) : actions[i]
      return <button role="menuitem" aria-label={entry.label} key={entry.label} disabled={live?.disabled}
        aria-disabled={!live || undefined} title={live ? undefined : '当前不可用，请稍后重试'}
        onClick={() => { if (live && !live.disabled) { close(); live.onClick() } }}>
        {entry.icon}<span>{entry.label}</span>
      </button>
    })}
  </div>
}
