import { useEffectEvent, useLayoutEffect, useRef } from 'react'
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronDown, PlugZap, RotateCcw, Search, X } from 'lucide-react'
import type { Desk, Session } from './session'
import { needsInputReview, terminalName, terminalStatus } from './wire'

type Props = {
  desk: Desk
  session: Session
  visible: boolean
  selected: boolean
  size: number
  cursorBlink: boolean
  split: boolean
  alternate?: Session
  select: (s: Session) => void
  menu: (s: Session, x: number, y: number) => void
  reconnect: () => void
  retryClose: () => void
  reviewing: boolean
  resumePaste: () => void
  close: () => void
  paste: (s: Session, text: string) => void
}

export function Pane({ desk, session: s, visible, selected, size, cursorBlink, split, alternate, select, menu, reconnect, retryClose, reviewing, resumePaste, close, paste }: Props) {
  const element = useRef<HTMLDivElement>(null)
  const find = useRef<HTMLInputElement>(null)
  const compositionStart = useRef(0)
  const review = useEffectEvent((text: string) => paste(s, text))
  const phase = s.wire.phase
  const status = terminalStatus(s.host, phase)
  const warning = s.wire.warning
  const closing = phase === 'closing' || desk.removing(s)
  const local = s.host.id === 'local'
  useLayoutEffect(() => { if (element.current) s.attach(element.current) }, [s])
  useLayoutEffect(() => {
    const area = s.terminal.textarea
    if (!area) return
    // WebView2 may split an insertion into separate input events, losing
    // line breaks. Intercept the original payload before xterm sees it.
    const inspect = (event: InputEvent) => {
      if (!event.cancelable || event.isComposing || event.defaultPrevented) return
      const text = event.inputType === 'insertLineBreak' ? '\n' : event.data
      if (!text || !needsInputReview(text)) return
      event.preventDefault()
      event.stopPropagation()
      if (area === document.activeElement) review(text)
    }
    area.addEventListener('beforeinput', inspect, true)
    return () => area.removeEventListener('beforeinput', inspect, true)
  }, [s])
  useLayoutEffect(() => { s.layout(visible, selected, size, cursorBlink) }, [s, visible, selected, size, cursorBlink])
  useLayoutEffect(() => {
    // Fit in the same commit as the search bar. Waiting for ResizeObserver
    // and another frame exposes xterm's temporary bottom-aligned rows.
    if (s.wire.phase !== 'initial') s.fitVisible()
    if (s.finding && visible && selected && !document.querySelector('dialog[open]')) {
      find.current?.focus({ preventScroll: true })
      find.current?.select()
    }
  }, [s, s.finding])
  return (
    <section className={'term-pane pty-pane' + (selected ? ' is-selected' : '')} aria-label={s.label} data-phase={phase}
      hidden={!visible}
      onPointerDownCapture={() => desk.select(s)} onFocusCapture={() => desk.select(s)}
      onContextMenuCapture={e => {
        if ((e.target as HTMLElement).closest('button,input')) return
        e.preventDefault()
        e.stopPropagation()
        desk.select(s)
        menu(s, e.clientX, e.clientY)
      }}>
      {s.finding && <div className="term-search" role="search" onKeyDown={e => {
        if (e.key !== 'Escape' || e.nativeEvent.isComposing || e.keyCode === 229) return
        e.preventDefault()
        e.stopPropagation()
        s.hideSearch()
      }}>
        <Search size={15} />
        <input aria-label="查找终端输出" ref={find} placeholder="查找当前会话" autoComplete="off" maxLength={160} spellCheck={false}
          value={s.query} onChange={e => s.find(e.target.value, true, true)} onKeyDown={e => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === 'Enter') { e.preventDefault(); s.find(s.query) }
          }} />
        <span role="status">{s.results}</span>
        <button aria-label="上一处" title="上一处" disabled={!s.query} onClick={() => s.find(s.query, false)}><ArrowUp size={15} /></button>
        <button aria-label="下一处" title="下一处" disabled={!s.query} onClick={() => s.find(s.query)}><ArrowDown size={15} /></button>
        <button aria-label="关闭搜索" title="关闭搜索" onClick={() => s.hideSearch()}><X size={15} /></button>
      </div>}
      <div className="pty-screen">
        <div className="pty-surface" ref={element}
          onCompositionStartCapture={() => {
            compositionStart.current = s.terminal.textarea?.value.length ?? 0
            s.composing = true
          }}
          onCompositionEndCapture={e => {
            s.composing = false
            const area = s.terminal.textarea
            if (!area || e.target !== area) return
            // insertCompositionText is not cancelable. xterm reads the
            // committed suffix in a timer. Remove only the risky suffix
            // now, leaving existing shell input and safe IME text intact.
            const suffix = area.value.slice(compositionStart.current)
            const text = needsInputReview(suffix) ? suffix : e.data
            if (!text || !needsInputReview(text)) return
            area.value = area.value.slice(0, compositionStart.current)
            if (area === document.activeElement) paste(s, text)
          }}
          onBlurCapture={() => { s.composing = false }}
          onPasteCapture={e => {
            e.preventDefault()
            e.stopPropagation()
            paste(s, e.clipboardData.getData('text/plain'))
          }}
          onDropCapture={e => { e.preventDefault(); e.stopPropagation() }}
          onDragOverCapture={e => { e.preventDefault(); e.dataTransfer.dropEffect = 'none' }}
        />
        {s.away && <button className="term-jump" onClick={() => { s.terminal.scrollToBottom(); s.focus() }}>
          <ChevronDown size={15} />回到底部</button>}
        {(phase === 'initial' || phase === 'opening') && <div className="pty-starting" role="status">
          正在打开 {local ? terminalName(s.host) : 'SSH 终端'}…
        </div>}
      </div>
      <footer className={'term-status' + (warning ? ' has-warning' : '')}>
        <span className={'term-led' + (s.live ? '' : ' offline')} aria-hidden="true" />
        {split && <span className="term-pane-number">{s.serial}</span>}
        {alternate && <button className="term-alternate" title="切换分屏" aria-label="切换分屏"
          onClick={() => select(alternate)}><ArrowUpDown size={13} />切换</button>}
        <span className="term-peer" title={s.terminalLabel + ' · ' + status}>
          {s.live ? local ? '本机' : 'SSH' : status} · {terminalName(s.host)}
          {!local && <> · <bdi>{s.host.user}</bdi></>}
        </span>
        {warning && <span className="pty-warning" title={warning} role="status">{warning}</span>}
        {s.review && !reviewing && <button className="term-reconnect pty-review-link" disabled={s.review.state === 'sending'} onClick={resumePaste}>
          {{ draft: '粘贴草稿', sending: '等待回执', sent: '粘贴已发送', unknown: '粘贴结果未知' }[s.review.state]}
        </button>}
        {phase === 'unconfirmed' && <button className="term-reconnect" disabled={desk.retryBlocked(s)}
          title={desk.retryBlocked(s) ? '正在等待同组分屏退出' : '重试关闭'} onClick={retryClose}>
          <RotateCcw size={14} />重试关闭
        </button>}
        {phase === 'closed' && !closing && <button className="term-reconnect" onClick={reconnect}>
          <PlugZap size={14} />{local ? '重新打开' : '重连'}
        </button>}
        <span className="term-dimensions" title="终端列数 × 行数">{s.terminal.cols} × {s.terminal.rows}</span>
        {split && <button disabled={closing} title={'关闭分屏 · ' + s.label} aria-label={'关闭分屏 · ' + s.label} onClick={close}><X size={14} /></button>}
      </footer>
    </section>
  )
}
