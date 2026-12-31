import { desktopDefaults, useDesktopOptions } from '../options'
import {
  Fragment, forwardRef, useCallback, useImperativeHandle, useLayoutEffect, useRef, useState,
  useSyncExternalStore, type RefObject,
} from 'react'
import {
  ArrowLeft, ArrowRight, ClipboardPaste, Columns2, Copy, Ellipsis, Eraser, List, Minus, PenLine, PlugZap,
  Plus, RotateCcw, Rows2, Search, Unplug, X,
} from 'lucide-react'
import { IconButton, Modal } from '../../ui'
import { Divider, Menu, type MenuItem } from '../../terminal/Widgets'
import type { RealTerminalProps, TerminalController, Peer } from '../types'
import { Desk, tabName, terminalLimit, type Session, type TerminalTab } from './session'
import { Capacity, type TerminalPool } from './Capacity'
import { available, normalizePaste, sessionPeer, terminalName } from './wire'
import { Pane } from './Pane'
import { Launch, LocalChoices } from './Launch'
import { SessionList } from './SessionList'
import { PromptView, type Prompt } from './Prompts'
import '@xterm/xterm/css/xterm.css'
import '../../terminal/terminal.css'
import './terminal.css'

type Popup = { kind: 'more' | 'tab' | 'screen'; session: Session; x: number; y: number; selection: string }
type Extent = { width: number; height: number }
const clamp = (n: number) => Math.max(11, Math.min(24, n))
function measure(setSize: (s: Extent) => void, [entry]: ResizeObserverEntry[]) {
  if (entry.contentRect.width) setSize({ width: entry.contentRect.width, height: entry.contentRect.height })
}

type TerminalProps = RealTerminalProps & { pool?: TerminalPool; viewLimit?: number }
export const RealTerminal = forwardRef<TerminalController, TerminalProps>(function RealTerminal(props, ref) {
  const host = props.host?.connected ? props.host : null
  const identity = host && [host.id, host.address, host.port, host.user, host.fingerprint]
  // Replacing an identity resets the PTYs but cannot replay a request that
  // has already been consumed by the previous owner of this connection ID.
  const handledOpen = useRef<RealTerminalProps['openRequest']>(undefined)
  return <HostTerminal key={JSON.stringify(identity)} {...props} host={host} handledOpen={handledOpen} ref={ref} />
})

type HostProps = TerminalProps & { handledOpen: RefObject<RealTerminalProps['openRequest']> }
const HostTerminal = forwardRef<TerminalController, HostProps>(function HostTerminal(props, ref) {
  const { active, api, host, handledOpen, onConnect, onSessionCount, onActiveSessionCount, toast, pool } = props
  const local = host?.id === 'local'
  const hosts = host ? [host] : []
  const [desk] = useState(() => new Desk())
  const revision = useSyncExternalStore(desk.subscribe, desk.snapshot)
  const [managing, setManaging] = useState(false)
  const limit = pool && terminalLimit(pool.occupied, pool.views)
  const { options, setTerminalFont } = useDesktopOptions()
  const font = options.terminalFont
  const [extent, setExtent] = useState<Extent>({ width: 900, height: 560 })
  const [prompt, setPrompt] = useState<(Prompt & { fromList?: boolean }) | { kind: 'shell' } | { kind: 'sessions' } | null>(null)
  const [popup, setPopup] = useState<Popup | null>(null)
  const [drag, setDrag] = useState<{ from: string; over?: string } | null>(null)
  const bar = useRef<HTMLDivElement>(null)
  const firstTabClick = useRef('')
  const stage = useRef<HTMLDivElement>(null)
  const first = useRef<HTMLButtonElement>(null)
  const current = useRef(props)
  const frame = useRef(0)
  const ticket = useRef(0)
  const review = useRef(0)
  const [reviewVersion, setReviewVersion] = useState(0)
  const alive = useRef(true)
  const canConfirm = () => alive.current && current.current.active && !document.hidden &&
    !api.getWindowState?.().hidden && review.current === reviewVersion
  const selected = desk.selected
  const tab = desk.current
  const index = tab ? desk.tabs.indexOf(tab) : -1
  const panes = desk.sessions
  const total = panes.length
  const running = panes.filter(s => s.wire.phase !== 'closed').length
  const narrow = extent.width < 690
  const dualPane = tab?.panes.length === 2
  const horizontal = dualPane && !narrow && tab.direction === 'columns'
  const vertical = dualPane && !horizontal
  const canSplit = dualPane || !!selected && selected.wire.phase !== 'closing' && available(selected.host, hosts)
  const even = tab?.ratio === .5
  const focus = useCallback(() => {
    cancelAnimationFrame(frame.current)
    frame.current = requestAnimationFrame(() => {
      if (!alive.current || !current.current.active || document.querySelector('dialog[open],.term-menu,.term-search:focus-within')) return
      if (desk.selected) desk.selected.focus()
      else first.current?.focus({ preventScroll: true })
    })
  }, [desk])
  useLayoutEffect(() => {
    current.current = props
    desk.synchronize(hosts)
  })
  useLayoutEffect(() => {
    if (!host || !pool) return
    const { desks } = pool
    desks.set(host.id, desk)
    return () => { if (desks.get(host.id) === desk) desks.delete(host.id) }
  }, [desk, host?.id, pool?.desks])
  useLayoutEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      ticket.current++
      cancelAnimationFrame(frame.current)
      desk.dispose()
    }
  }, [desk])
  useLayoutEffect(() => { onSessionCount(total) }, [total, onSessionCount])
  useLayoutEffect(() => {
    // WebView2 and the native tray can report visibility independently.
    // Invalidate unfinished clipboard reads even if a window is reopened
    // before the clipboard promise resolves. Already submitted input and
    // the background output stream keep their normal ordering.
    let generation = api.getWindowState?.().generation
    const changed = () => {
      ticket.current++
      const state = api.getWindowState?.()
      if (current.current.active && (document.hidden || state?.hidden || generation !== state?.generation)) {
        // Revoke the old click synchronously even if React batches hide
        // and restore together. Do not interrupt input already submitted.
        setReviewVersion(++review.current)
        setManaging(false)
        setPopup(null)
        setDrag(null)
        setPrompt(value => value && ['close', 'disconnect', 'reconnect', 'shell'].includes(value.kind) ? null : value)
      }
      generation = state?.generation
      for (const session of desk.sessions) session.windowChanged()
    }
    document.addEventListener('visibilitychange', changed)
    const unsubscribe = api.onWindowState?.(changed)
    return () => { unsubscribe?.(); document.removeEventListener('visibilitychange', changed) }
  }, [api, desk])
  // Protect opening and unconfirmed sessions on exit. Only an authoritative
  // exit frees the slot. A retained history is counted separately.
  useLayoutEffect(() => { onActiveSessionCount?.(running) }, [running, onActiveSessionCount])
  const unconfirmed = useRef(new Set<string>())
  useLayoutEffect(() => {
    const failed = desk.sessions.filter(s => s.wire.phase === 'unconfirmed')
    for (const s of failed) if (!unconfirmed.current.has(s.id) && current.current.active && !s.hidden) {
      toast(s.label + ' · ' + s.wire.warning + '可在会话中重试关闭。', 'error')
    }
    unconfirmed.current = new Set(failed.map(s => s.id))
  }, [desk, revision, toast])
  useLayoutEffect(() => {
    if (prompt && (prompt.kind === 'sessions' && !total || 'session' in prompt && !desk.tabOf(prompt.session))) {
      setPrompt(null)
      focus()
    }
    // An asynchronous close must never steal focus from another input.
    else if (active && document.activeElement === document.body) focus()
  }, [active, total, focus, desk, prompt])
  useLayoutEffect(() => {
    ticket.current++
    if (!active || !stage.current) {
      setPopup(null)
      setPrompt(null)
      setManaging(false)
      setDrag(null)
      return
    }
    focus()
    const observer = new ResizeObserver(measure.bind(null, setExtent))
    observer.observe(stage.current)
    return observer.disconnect.bind(observer)
  }, [active, focus])
  useLayoutEffect(() => {
    ticket.current++
    if (!active) return
    const container = bar.current
    const item = container?.querySelector<HTMLElement>('.term-tab.is-active')
    if (!container || !item) return
    const edge = item.offsetLeft + item.offsetWidth - container.clientWidth
    if (edge > container.scrollLeft) container.scrollLeft = edge
    if (item.offsetLeft < container.scrollLeft) container.scrollLeft = item.offsetLeft
  }, [active, tab?.id, selected?.id, total, index, extent.width, tab?.name, drag?.from])

  useImperativeHandle(ref, () => ({
    focus,
    confirmInsert(hostId: string, path: string) {
      const { host: target, active: visible, toast: report } = current.current
      if (document.querySelector('dialog[open] .pty-confirm,dialog[open] #pty-rename,dialog[open].pty-picker,dialog[open].pty-list-dialog,dialog[open].pty-capacity-dialog')) {
        report('请先完成当前终端确认。新路径未发送。', 'info')
        return
      }
      if (!visible || !target?.connected || target.id !== hostId || target.id === 'local') {
        report('目标主机不可用，未发送路径。', 'error')
        return
      }
      ticket.current++
      setPopup(null)
      if (desk.selected?.host.id !== hostId || !desk.selected.live) {
        const firstLive = desk.sessions.find(s => s.host.id === hostId && s.live)
        if (firstLive) desk.select(firstLive)
      }
      setPrompt({ kind: 'insert', host: sessionPeer(target), path })
    },
  }), [focus, desk])

  function choose(session: Session) {
    desk.select(session)
    focus()
  }
  function create(peer: Peer, direction?: TerminalTab['direction']) {
    try {
      const target = current.current.host
      if (!active || !canConfirm() || !target || !available(peer, [target])) {
        throw new Error('当前主机已变化，请重新选择。')
      }
      if (local && peer.shell !== 'powershell' && peer.shell !== 'cmd') throw new Error('请选择本机终端。')
      if (limit) { setManaging(true); return undefined }
      const owner = local ? { ...target, shell: peer.shell } : target
      const session = desk.create(api, owner, options, direction, current.current.maxSessions, current.current.viewLimit)
      focus()
      return session
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : '无法创建终端。', 'error')
      return undefined
    }
  }
  useLayoutEffect(() => {
    const request = props.openRequest
    if (!request || request === handledOpen.current) return
    handledOpen.current = request
    if (!active || prompt) return
    if (!host || host.id !== request.hostId) {
      toast('所选主机已断开，未新建会话。', 'error')
      return
    }
    setPopup(null)
    newTab()
  }, [active, props.openRequest, host, handledOpen])
  function newTab() {
    if (limit) setManaging(true)
    else if (local && !desk.current) focus()
    else if (local) setPrompt({ kind: 'shell' })
    else if (host) create(host)
    else onConnect()
  }
  function reconnect(session: Session) {
    if (limit) { setManaging(true); return }
    setPrompt({ kind: 'reconnect', session })
  }
  function retryClose(session: Session) {
    if (session.wire.phase !== 'unconfirmed' || desk.retryBlocked(session)) return
    const ids = session.retryRemoval
    const peers = desk.tabOf(session)?.panes
    if (ids) setPrompt({ kind: 'close', session, whole: !!peers && peers.every(s => ids.includes(s.id)) })
    else setPrompt({ kind: 'disconnect', session })
  }
  function split(direction: TerminalTab['direction']) {
    if (!tab) return
    if (tab.panes.length === 2) {
      if (direction === 'columns' ? horizontal : vertical) tab.ratio = .5
      tab.direction = direction
      desk.changed()
      focus()
    } else create(tab.selected.host, direction)
    if (direction === 'columns' && narrow) toast('当前宽度较小，分屏自动上下排列。')
  }
  function zoom(step: number) {
    setTerminalFont(step ? clamp(font + step) : desktopDefaults.terminalFont)
    focus()
  }
  function find(session: Session) {
    cancelAnimationFrame(frame.current)
    const input = stage.current?.querySelector<HTMLInputElement>('.term-grid:not([hidden]) .term-pane.is-selected .term-search input')
    const text = session.terminal.getSelection()
    session.finding = true
    if (text && text.length <= 160 && !text.includes('\n')) session.find(text, true, true)
    else if (session.query) session.find(session.query, true, true)
    else desk.changed()
    // Pane handles the first focus in its layout commit. Repeated clicks
    // should not select text the user types before the next animation frame.
    if (input && !document.querySelector('dialog[open]')) { input.focus(); input.select() }
  }
  async function copy(text: string) {
    if (!text) { toast('请先选择终端文字。'); return }
    try { await navigator.clipboard.writeText(text); toast('已复制选区。', 'success') }
    catch { toast('无法写入剪贴板，请检查系统剪贴板权限。', 'error') }
  }
  function paste(session: Session, text: string) {
    if (!active || session.hidden || !session.ready || desk.selected !== session || !available(session.host, hosts) ||
      session.composing || document.querySelector('dialog[open]')) return
    try {
      if (session.review) {
        toast('该会话还有粘贴预览，请先查看。新内容未发送。', 'info')
        resumePaste(session)
        return
      }
      const safe = normalizePaste(text)
      if (/[\n\t]/.test(safe)) {
        session.review = { text: safe, state: 'draft' }
        setPrompt({ kind: 'paste', session, review: session.review, epoch: session.wire.epoch })
      } else {
        void session.paste(safe).then(ok => {
          if (!ok && alive.current) toast('粘贴未收到确认，请核对原会话。', 'error')
        })
      }
    } catch (error) { toast(error instanceof Error ? error.message : '无法粘贴。', 'error') }
  }
  function resumePaste(session: Session) {
    if (!canConfirm() || !desk.tabOf(session) || !session.review || session.review.state === 'sending') return
    desk.select(session)
    setPrompt({ kind: 'paste', session, review: session.review, epoch: null })
  }
  async function clipboard(session: Session) {
    if (session.hidden || !session.ready) return
    session.focus()
    const request = ++ticket.current
    const generation = api.getWindowState?.().generation
    const epoch = session.wire.epoch
    try {
      const text = await navigator.clipboard.readText()
      if (request !== ticket.current || session.hidden || generation !== api.getWindowState?.().generation ||
        !alive.current || !current.current.active || desk.selected !== session ||
        epoch !== session.wire.epoch || document.activeElement !== session.terminal.textarea) return
      paste(session, text)
    } catch {
      if (request === ticket.current && alive.current) toast('无法读取剪贴板，请检查系统剪贴板权限。', 'error')
    }
  }
  function menu(kind: Popup['kind'], session: Session, x: number, y: number) {
    ticket.current++
    desk.select(session)
    setPopup({ kind, session, x, y, selection: session.terminal.getSelection() })
  }
  function actions(target: Popup): (MenuItem | null)[] {
    const s = target.session
    const entries: (MenuItem | null)[] = []
    if (!tab || tab.selected !== s) return []
    if (target.kind === 'screen') entries.push(
      { text: '复制选区', icon: <Copy size={15} />, disabled: !target.selection,
        run: () => { void copy(target.selection); focus() } },
      { text: '粘贴', icon: <ClipboardPaste size={15} />, disabled: !s.live, run: () => void clipboard(s) },
      { text: '查找', icon: <Search size={15} />, run: () => find(s) }, null,
    )
    else {
      entries.push({ text: '重命名标签', icon: <PenLine size={15} />, run: () => setPrompt({ kind: 'rename', session: s, name: tabName(tab) }) })
      if (desk.tabs.length > 1) entries.push(
        { text: '向左移动标签', icon: <ArrowLeft size={15} />, disabled: index <= 0, run: () => { desk.move(tab, index - 1); focus() } },
        { text: '向右移动标签', icon: <ArrowRight size={15} />, disabled: index >= desk.tabs.length - 1, run: () => { desk.move(tab, index + 1); focus() } },
      )
      entries.push(null)
    }
    if (canSplit && !narrow && (!horizontal || !even)) entries.push({
      text: horizontal ? '左右等分' : '左右分屏', icon: <Columns2 size={15} />, run: () => split('columns'),
    })
    if (canSplit && (!vertical || !even)) entries.push({
      text: vertical ? '上下等分' : '上下分屏', icon: <Rows2 size={15} />, run: () => split('rows'),
    })
    entries.push(
      { text: '放大字号', icon: <Plus size={15} />, disabled: font >= 24, run: () => zoom(1) },
      { text: '缩小字号', icon: <Minus size={15} />, disabled: font <= 11, run: () => zoom(-1) },
      { text: '还原字号', icon: <RotateCcw size={15} />, disabled: font === desktopDefaults.terminalFont, run: () => zoom(0) },
      { text: '清空本地回看', icon: <Eraser size={15} />, run: () => { s.terminal.clear(); focus() } }, null,
      s.wire.phase === 'closed'
        ? { text: local ? '重新打开' : '重新连接', icon: <PlugZap size={15} />, disabled: desk.removing(s), run: () => reconnect(s) }
        : s.wire.phase === 'unconfirmed'
          ? { text: '重试关闭', icon: <RotateCcw size={15} />, disabled: desk.retryBlocked(s), run: () => retryClose(s) }
          : { text: local ? '结束会话' : '断开连接', icon: <Unplug size={15} />, disabled: !s.live, run: () => setPrompt({ kind: 'disconnect', session: s }) },
      { text: target.kind === 'screen' && tab.panes.length > 1 ? '关闭分屏' : '关闭标签', icon: <X size={15} />, danger: true,
        disabled: (target.kind === 'screen' ? [s] : tab.panes).some(p => p.wire.phase === 'closing' || desk.removing(p)),
        run: () => setPrompt({ kind: 'close', session: s, whole: target.kind !== 'screen' }) },
    )
    return entries
  }
  function dismiss() {
    if (prompt?.kind === 'close' && prompt.fromList && desk.sessions.length) {
      setPrompt({ kind: 'sessions' })
      return
    }
    setPrompt(null)
    focus()
  }
  function locate(session: Session) {
    const target = pool?.desks.get(session.host.id)
    if (!target?.tabOf(session) || !canConfirm()) return
    target.select(session)
    setManaging(false)
    setPrompt(null)
    if (target === desk) focus()
    else pool?.onLocate?.(session.host.id)
  }
  const dragged = drag && desk.tabs.findIndex(t => t.id === drag.from)
  return <div className={'term-page pty-page' + (tab ? ' has-tabs' : '')} data-terminal=""
    onBlurCapture={event => { if (event.target instanceof HTMLTextAreaElement) ticket.current++ }}>
    {limit && <button className="pty-limit" aria-haspopup="dialog" onClick={() => setManaging(true)}>
      {limit}<b>管理全部会话</b><ArrowRight size={14} />
    </button>}
    {tab && selected && <div className="term-toolbar" onClickCapture={e => {
      const target=e.target as HTMLElement
      if(e.detail===1)firstTabClick.current=target.closest('[role=tab]')?.id??''
      // Adding a tab can move another action under the same pointer.
      // Rapid zoom steps are safe, but a new shell requires its own click.
      if(e.detail>1&&!target.closest('.term-zoom')){
        e.preventDefault()
        e.stopPropagation()
      }
    }}>
      <div className="term-tabs" role="tablist" aria-label={local ? '本机终端标签' : 'SSH 终端标签'} ref={bar} onWheel={event => {
        if (!event.ctrlKey && event.deltaY) event.currentTarget.scrollLeft += event.deltaY
      }}>
        {desk.tabs.map((t, i) => {
          const s = t.selected
          const failed = t.panes.find(p => p.wire.phase === 'unconfirmed')
          const closing = t.panes.some(p => p.wire.phase === 'closing')
          const drop = drag?.over === t.id && dragged !== null && dragged !== i ? (dragged < i ? ' drop-right' : ' drop-left') : ''
          return <div key={t.id} className={'term-tab' + (t === tab ? ' is-active' : '') + drop}
            onContextMenu={e => { e.preventDefault(); menu('tab', s, e.clientX, e.clientY) }}
            onDragOver={e => {
              if (!drag) return
              e.preventDefault()
              e.dataTransfer.dropEffect = 'move'
              if (drag.over !== t.id) setDrag({ ...drag, over: t.id })
              if (!bar.current) return
              const bounds = bar.current.getBoundingClientRect()
              if (e.clientX < bounds.left + 18) bar.current.scrollLeft -= 10
              if (e.clientX > bounds.right - 18) bar.current.scrollLeft += 10
            }}
            onDrop={e => {
              e.preventDefault()
              const origin = desk.tabs.find(candidate => candidate.id === drag?.from)
              if (origin) desk.move(origin, i)
              setDrag(null)
              focus()
            }}>
            <button role="tab" id={'pty-' + t.id} aria-controls={'pty-panel-' + t.id} aria-selected={t === tab}
              className="term-tab-button" title={failed ? failed.terminalLabel + ' · ' + failed.wire.warning : s.terminalLabel}
              aria-label={tabName(t) + ' · ' + s.serial + (failed ? ' · 关闭未确认' : closing ? ' · 正在关闭' : '')}
              draggable onDragStart={e => {
                e.dataTransfer.setData('application/x-serverview-session', 'tab')
                e.dataTransfer.effectAllowed = 'move'
                setDrag({ from: t.id })
              }} onDragEnd={() => setDrag(null)}
              onClick={() => choose(s)} onDoubleClick={e => {
                if(firstTabClick.current===e.currentTarget.id)setPrompt({ kind: 'rename', session: s, name: tabName(t) })
              }}>
              <span className={'term-led' + (failed ? ' needs-review offline' : s.live ? '' : ' offline')} />
              <span className="term-tab-name">{tabName(t)}</span><small>{s.serial}</small>
              {t.panes.length > 1 && (narrow || t.direction === 'rows' ? <Rows2 size={13} /> : <Columns2 size={13} />)}
            </button>
            <button className="term-tab-close" aria-label={'关闭标签 · ' + s.label} title={closing ? '正在关闭' : '关闭标签'} disabled={closing}
              onClick={() => setPrompt({ kind: 'close', session: s, whole: true })}><X size={14} /></button>
          </div>
        })}
      </div>
      <IconButton className="pty-new" label={local ? '新建本机终端' : '新建会话'} aria-haspopup={local ? 'dialog' : undefined}
        title={local ? '新建本机终端' : '新建会话 · ' + terminalName(selected.host)} onClick={newTab}><Plus size={17} /></IconButton>
      <div className="term-actions">
        <IconButton className="pty-session-button" label="会话列表" aria-haspopup="dialog"
          title={'会话列表 · 共 ' + total + ' 个会话'} onClick={() => setPrompt({ kind: 'sessions' })}>
          <List size={17} /><span>会话列表</span><b>{total}</b>
        </IconButton>
        <span className="term-zoom">
          <IconButton className="sm" label="缩小字号" disabled={font <= 11} onClick={() => zoom(-1)}><Minus size={14} /></IconButton>
          <button aria-label="还原字号" title="还原字号" onClick={() => zoom(0)}>{font}px</button>
          <IconButton className="sm" label="放大字号" disabled={font >= 24} onClick={() => zoom(1)}><Plus size={14} /></IconButton>
        </span>
        <IconButton label="查找终端" onClick={() => find(selected)}><Search size={17} /></IconButton>
        <IconButton label="左右分屏" className={'term-columns' + (horizontal ? ' active' : '')}
          disabled={!canSplit || horizontal && even} title={horizontal && !even ? '恢复左右等分' : '左右分屏'} aria-pressed={horizontal}
          onClick={() => split('columns')}><Columns2 size={17} /></IconButton>
        <IconButton label="上下分屏" className={vertical ? 'active' : ''}
          disabled={!canSplit || vertical && even} title={vertical && !even ? '恢复上下等分' : '上下分屏'} aria-pressed={vertical}
          onClick={() => split('rows')}><Rows2 size={17} /></IconButton>
        <IconButton label="更多终端操作" data-term-toggle="" aria-haspopup="menu" aria-expanded={popup?.kind === 'more'}
          onClick={e => {
            if (popup?.kind === 'more') { setPopup(null); focus(); return }
            const r = e.currentTarget.getBoundingClientRect()
            menu('more', selected, r.right - 222, r.bottom + 5)
          }}><Ellipsis size={18} /></IconButton>
      </div>
    </div>}
    <div ref={stage} className="term-stage">
      {!tab && <Launch host={host} first={first} open={create}
        connect={onConnect} manage={props.onManage} />}
      {desk.tabs.map(t => {
        const columns = !narrow && t.direction === 'columns'
        const dual = t.panes.length === 2
        const paged = dual && !columns && extent.height < 148 + 2 * Math.round(font * 1.6)
        const min = Math.min(.5, columns ? 290 / Math.max(1, extent.width - 8) : 126 / Math.max(1, extent.height - 8))
        const ratio = Math.max(min, Math.min(1 - min, t.ratio))
        const whole = 'minmax(0,1fr)'
        const template = dual && !paged ? ratio + 'fr 8px ' + (1 - ratio) + 'fr' : whole
        return <div role="tabpanel" id={'pty-panel-' + t.id} aria-labelledby={'pty-' + t.id} key={t.id} hidden={tab !== t}
          className={'term-grid ' + (columns ? 'term-cols' : 'term-rows') + (dual ? ' is-split' : '')}
          style={{ gridTemplateColumns: columns ? template : whole, gridTemplateRows: columns ? whole : template }}>
          {t.panes.map((s, i) => <Fragment key={s.id}>
            {i === 1 && !paged && <Divider columns={columns} min={min} ratio={ratio} onChange={value => { t.ratio = value; desk.changed() }} />}
            <Pane desk={desk} session={s} visible={active && tab === t && (!paged || selected === s)}
              selected={selected === s} size={font} cursorBlink={options.cursorBlink}
              split={dual} alternate={paged ? t.panes[1 - i] : undefined}
              select={choose} menu={(session, x, y) => menu('screen', session, x, y)} paste={paste}
              close={() => setPrompt({ kind: 'close', session: s })}
              retryClose={() => retryClose(s)}
              reviewing={prompt?.kind === 'paste' && prompt.session === s}
              resumePaste={() => resumePaste(s)}
              reconnect={() => reconnect(s)} />
          </Fragment>)}
        </div>
      })}
    </div>
    {active && popup && popup.session === selected && <Menu x={popup.x} y={popup.y} items={actions(popup)}
      close={restore => { setPopup(null); if (restore) focus() }} />}
    {active && prompt && (prompt.kind === 'sessions'
      ? <SessionList desk={desk} tabs={desk.tabs} selected={selected} onDismiss={dismiss}
        manage={pool && (pool.views > pool.occupied || limit) ? () => setManaging(true) : undefined}
        onChoose={s => { setPrompt(null); choose(s) }}
        onCloseSession={s => { if (desk.tabOf(s) && !desk.removing(s)) setPrompt({ kind: 'close', session: s, fromList: true }) }} />
      : prompt.kind === 'shell'
        ? <Modal title="新建本机终端" onClose={dismiss} width={440} className="pty-picker"
          footer={<button className="btn" data-autofocus onClick={dismiss}>取消</button>}>
          {host && local && <LocalChoices choose={shell => {
            if (create({ ...host, shell })) setPrompt(null)
          }} />}
        </Modal>
      : <PromptView key={prompt.kind}
        value={prompt} desk={desk} hosts={hosts} reviewVersion={reviewVersion} canConfirm={canConfirm}
        onManage={props.onManage ?? onConnect} create={create}
        close={dismiss} finish={(s, text) => { desk.select(s); dismiss(); toast(text, 'success') }} />)}
    {active && pool && managing && <Capacity pool={pool} current={desk} canConfirm={canConfirm}
      close={() => { setManaging(false); if (!prompt) focus() }} locate={locate} />}
  </div>
})
