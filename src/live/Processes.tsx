import { memo, useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefCallback, type RefObject } from 'react'
import { ArrowDown, ArrowDownUp, ArrowUp, ChevronRight, CircleAlert, Clock3, LoaderCircle, RefreshCw, Search, X } from 'lucide-react'
import { DisclosureTriangle, IconButton } from '../ui'
import { revealMonitorTarget } from '../monitor/position'
import type { ProcessActions, ProcessSnapshot } from './types'
import { ProcessDialog } from './ProcessDialog'
import { ProcessMenu, type ProcessAnchor } from './ProcessMenu'
import { useProcessCommands } from './processCommands'
import { useProcessWindow } from './processWindow'
import { durationLabel, memoryLabel, memoryTitle, readable, snapshotRows, stamp, type Detail, type Row } from './processData'
import './processes.css'

type Order = 'gpu' | 'desc' | 'asc'
type Props = {
  data: ProcessSnapshot
  cards: number[]
  at: number
  ended: boolean
  inspecting?: boolean
  active?: boolean
  identity?: string
  actions?: ProcessActions
}

function filteredProcesses(rows: Row[], query: string, order: Order) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  return rows.filter(row => terms.every(term => {
    const pid = String(row.pid)
    if (term.startsWith('pid:')) return pid === term.slice(4)
    if (term.startsWith('user:')) return row.user?.toLowerCase() === term.slice(5)
    if (/^\d+$/.test(term)) return pid.includes(term) || row.user === term
    return row.user?.toLowerCase().includes(term) || row.name?.toLowerCase().includes(term)
  })).sort((a, b) => {
    if (order !== 'gpu' && a.usedMiB !== b.usedMiB) {
      if (a.usedMiB === null) return 1
      if (b.usedMiB === null) return -1
      return order === 'desc' ? b.usedMiB - a.usedMiB : a.usedMiB - b.usedMiB
    }
    return a.gpu - b.gpu || a.pid - b.pid
  })
}

function SampleTime({ data, at, ended, inspecting=true }: Omit<Props, 'cards'>) {
  const latest = stamp(data.at), chart = stamp(at)
  const historical = inspecting && readable(data) && latest && chart && Math.round(data.at) !== Math.round(at)
  const acrossDay = chart && latest?.day !== chart.day
  const show = (value: NonNullable<ReturnType<typeof stamp>>) =>
    (acrossDay ? value.day + ' ' : '') + value.clock +
    (historical && !acrossDay && latest.clock === chart.clock ? value.milliseconds : '')
  return <div className="lp-time">
    <span className="lp-stamp" title={latest?.full}>
      <Clock3 size={13} />{readable(data)?'最新一帧':'本次查询'}
      {latest ? <time dateTime={latest.iso}>{show(latest)}</time> : '时间不可用'}
    </span>
    {ended && <span className="lp-ended">未实时刷新</span>}
    {historical && <span className="lp-history">
      图表 <time dateTime={chart.iso} title={chart.full}>{show(chart)}</time>，进程仅显示最新一帧
    </span>}
  </div>
}

function focusInView(element: HTMLElement | null | undefined) {
  if (!element) return
  element.focus({ preventScroll: true })
  revealMonitorTarget(element)
}

// React detaches the ref before removing a DOM node. Checking focus here
// distinguishes an exited process from a user who already moved elsewhere.
function watchFocus(lost: RefObject<boolean>, node: HTMLElement | null) {
  if (!node) return
  return () => { if (document.activeElement === node) lost.current = true }
}

const ProcessTable = memo(function ProcessTable({ rows, order, sort, scope, shown, inspect, context, track }: {
  rows: Row[]; order: Order; sort: () => void; scope: string; shown: boolean
  inspect: (row: Row) => void; context?: (row: Row, x: number, y: number) => void; track: RefCallback<HTMLElement>
}) {
  const [cursor, setCursor] = useState('')
  const { list, record, rememberFocus, height, indices } = useProcessWindow(rows, scope, shown, cursor)
  const pendingFocus = useRef('')
  const Icon = order === 'gpu' ? ArrowDownUp : order === 'desc' ? ArrowDown : ArrowUp
  useLayoutEffect(() => {
    const key = pendingFocus.current
    pendingFocus.current = ''
    if (shown && key === cursor && key)
      focusInView(list.current?.querySelector('[data-process="' + key + '"]'))
  }, [cursor, shown])
  if (!shown) return null
  const choice = rows.some(row => row.key === cursor) ? cursor : rows[0]?.key
  function keyDown(event: KeyboardEvent<HTMLDivElement>, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
    const el = list.current
    if (!el) return
    const step = Math.max(1, Math.floor(el.clientHeight / event.currentTarget.offsetHeight) - 1)
    const destinations: Record<string, number> = {
      ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: rows.length - 1,
      PageUp: index - step, PageDown: index + step,
    }
    if (event.key === 'Enter' || event.key === ' ') {
      if (!event.repeat) inspect(rows[index])
    } else if (Object.hasOwn(destinations, event.key)) {
      const next = Math.max(0, Math.min(rows.length - 1, destinations[event.key]))
      const target = el.querySelector<HTMLElement>('[data-index="' + next + '"]')
      if (target) focusInView(target)
      else {
        pendingFocus.current = rows[next].key
        setCursor(rows[next].key)
      }
    } else return
    event.preventDefault()
    event.stopPropagation()
  }
  const extended = rows.some(row => row.state || row.elapsedSec != null || row.memoryMiB != null)
  return <div ref={list} className={'mon-proc-table' + (extended ? ' lp-extended' : '')} role="table" aria-label="最新一帧 GPU 计算进程"
    aria-rowcount={rows.length + 1} onScroll={event => record(event.currentTarget)}
    onFocus={event => {
      const target = event.target, container = event.currentTarget
      rememberFocus(container)
      // Native Tab navigation scrolls the inner list but can leave the
      // focused PID behind the outer sticky toolbar or bottom navigation.
      if (target.matches('.mon-proc-row:focus-visible')) requestAnimationFrame(() => {
        if (document.activeElement !== target || !target.matches(':focus-visible')) return
        revealMonitorTarget(target)
        rememberFocus(container)
      })
    }}>
    <div className="mon-proc-head" role="row" aria-rowindex={1}>
      <div role="columnheader" aria-sort={order === 'gpu' ? 'ascending' : 'none'}>GPU</div>
      <div role="columnheader">进程</div>
      <div role="columnheader">用户</div>
      <div role="columnheader">PID</div>
      {extended && <>
        <div role="columnheader" className="lp-state">状态</div>
        <div role="columnheader" className="lp-elapsed">运行时长</div>
        <div role="columnheader" className="lp-ram">系统内存</div>
      </>}
      <div role="columnheader" aria-sort={order === 'gpu' ? 'none' : order === 'desc' ? 'descending' : 'ascending'}>
        <button type="button" ref={track} onClick={sort}
          title={order === 'gpu' ? '按显存从高到低排列' : order === 'desc' ? '按显存从低到高排列' : '恢复 GPU 编号顺序'}>
          显存占用<Icon size={14} />
        </button>
      </div>
    </div>
    {indices.map((index, position) => {
      const row = rows[index]
      const gap = position ? index - indices[position - 1] - 1 : 0
      return <div className="mon-proc-row" role="row" key={row.key} data-process={row.key} data-index={index}
      aria-rowindex={index + 2} style={gap ? { marginBlockStart: gap * height } : undefined}
      ref={track} tabIndex={choice === row.key ? 0 : -1} aria-haspopup="dialog" aria-description={context ? '点击查看详情，右键打开进程操作' : '点击查看采样快照'}
      onContextMenu={context ? e => {
        e.preventDefault()
        e.currentTarget.focus({ preventScroll: true })
        context(row, e.clientX, e.clientY)
      } : undefined}
      onFocus={() => setCursor(row.key)} onKeyDown={e => keyDown(e, index)}
      onClick={event => {
        const selection = window.getSelection()
        if (selection && !selection.isCollapsed && event.currentTarget.contains(selection.anchorNode)) return
        event.currentTarget.focus({ preventScroll: true })
        inspect(row)
      }}>
      <div role="cell" title={'GPU ' + row.gpu}><span>GPU {row.gpu}</span></div>
      <div role="cell" title={row.name || '此次采样未取得进程短名'}>
        <code dir="ltr">{row.name || '—'}</code>
        <small><bdi title={row.user || '此次采样未取得用户'}>{row.user || '—'}</bdi><span>PID {row.pid}</span></small>
      </div>
      <div role="cell" title={row.user || '此次采样未取得用户'}><bdi>{row.user || '—'}</bdi></div>
      <div role="cell" title={String(row.pid)}>{row.pid}</div>
      {extended && <>
        <div role="cell" className="lp-state" title={row.state || '此次采样未取得进程状态'}>{row.state || '—'}</div>
        <div role="cell" className="lp-elapsed" title={durationLabel(row.elapsedSec)}>{durationLabel(row.elapsedSec)}</div>
        <div role="cell" className="lp-ram" title={row.memoryMiB == null ? '此次采样未取得系统内存' : row.memoryMiB + ' MiB'}>
          {memoryLabel(row.memoryMiB)}
        </div>
      </>}
      <div role="cell" title={memoryTitle(row.usedMiB)}>
        {memoryLabel(row.usedMiB)}<ChevronRight size={14} aria-hidden="true" />
      </div>
    </div>})}
  </div>
})

export function LiveProcesses(props: Props) {
  return <ProcessPanel key={props.identity} {...props} />
}

function ProcessPanel({ data, cards, at, ended, inspecting, active = true, actions }: Props) {
  const [query, setQuery] = useState('')
  const [order, setOrder] = useState<Order>('gpu')
  const [expanded, expand] = useState(true)
  const [detail, setDetail] = useState<Detail | null>(null)
  const [menu, setMenu] = useState<ProcessAnchor | null>(null)
  const notice = useRef<HTMLDivElement>(null)
  const focusNotice = useRef(false)
  const root = useRef<HTMLElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const restore = useRef<Row | null>(null)
  const lost = useRef(false)
  const track = useMemo(() => watchFocus.bind(null, lost), [])
  const body = useId()
  const field = useRef<HTMLInputElement>(null)
  const ids = [...new Set(cards)].sort((a, b) => a - b)
  const cardKey = ids.join(',')
  const { rows: all, partial } = useMemo(() => snapshotRows(data, []), [data.status, data.rows])
  const source = useMemo(() => ids.length ? all.filter(row => ids.includes(row.gpu)) : all, [all, cardKey])
  const commands = useProcessCommands(actions, all, !!inspecting, ended, active)
  const rows = useMemo(() => filteredProcesses(source, query, order), [source, query, order])
  const sort = useCallback(() => setOrder(value => value === 'gpu' ? 'desc' : value === 'desc' ? 'asc' : 'gpu'), [])
  const origin = useMemo(() => actions && ({
    scope: actions.scope, kind: actions.kind, hostLabel: actions.hostLabel, account: actions.account,
  }), [actions?.scope, actions?.kind, actions?.hostLabel, actions?.account])
  const capture = useCallback((selected: Row): Detail => ({
    selected, at: data.at,
    // Always use the full snapshot for this PID, including unselected cards.
    records: all.filter(item => item.pid === selected.pid).sort((a, b) => a.gpu - b.gpu),
    source: origin,
  }), [all, data.at, origin])
  const inspect = useCallback((row: Row) => {
    if (active && expanded && !document.querySelector('dialog[open]')) setDetail(capture(row))
  }, [active, expanded, capture])
  const context = useCallback((row: Row, x: number, y: number) => {
    if (active && expanded && !document.querySelector('dialog[open]')) setMenu({ detail: capture(row), x, y })
  }, [active, expanded, capture])
  const closeMenu = useCallback((returnFocus = false) => {
    if (returnFocus && menu) restore.current = menu.detail.selected
    setMenu(null)
  }, [menu])
  function closeDialog(submitted = false) {
    if (!detail) return
    commands.cancel()
    focusNotice.current = submitted
    restore.current = submitted ? null : detail.selected
    setDetail(null)
  }
  useLayoutEffect(() => {
    const detached = lost.current
    lost.current = false
    if (!active) {
      restore.current = null
      if (detail) setDetail(null)
      if (menu) setMenu(null)
      const focused = document.activeElement
      if (focused instanceof HTMLElement && root.current?.contains(focused)) focused.blur()
      return
    }
    if (focusNotice.current && !detail && notice.current) {
      focusNotice.current = false
      focusInView(notice.current)
      return
    }
    const origin = restore.current
    if (detail || menu || (!origin && !detached)) return
    restore.current = null
    if (document.querySelector('dialog[open]')) return
    if (!origin) {
      if (document.activeElement === document.body) focusInView(toggle.current)
      return
    }
    const same = rows.find(row => row.key === origin.key && row.name === origin.name && row.user === origin.user && row.identity === origin.identity)
    const element = same && root.current?.querySelector<HTMLElement>('[data-process="' + same.key + '"]')
    focusInView(element || toggle.current)
  }, [active, detail, rows, expanded, menu, actions?.canAct])
  const clear = () => { setQuery(''); field.current?.focus({ preventScroll: true }) }
  const usable = readable(data)
  const noMatches = usable && !rows.length && !!source.length && !!query.trim()
  const reason = data.status === 'denied' ? '无权限读取 GPU 计算进程'
    : !usable ? '未取得 GPU 计算进程数据'
      : noMatches ? '没有符合筛选条件的进程'
        : partial ? '这次采样未返回可显示的进程'
          : ids.length ? '所选 GPU 在最新一帧没有计算进程' : '最新一帧没有 GPU 计算进程'
  return <section className="panel mon-processes lp-processes" data-reading="processes" aria-label="GPU 计算进程"
    ref={root} onKeyDown={e => { if ((e.target as HTMLElement).closest('dialog')) e.stopPropagation() }}>
    <header>
      <h2><button className="lp-toggle" type="button" ref={toggle} aria-controls={body}
        aria-expanded={expanded} title={(expanded ? '收起' : '展开') + ' GPU 计算进程'}
        onClick={() => expand(value => !value)}>GPU 计算进程<DisclosureTriangle /></button>
        {usable && <span title="同一 PID 跨卡使用时分行显示">{rows.length} 条</span>}</h2>
      {partial && <span className="lp-warning" title="部分记录或字段未取得。缺失字段显示为 —。">
        <CircleAlert size={13} />数据可能不完整
      </span>}
      {!expanded && !usable && <span className="lp-warning">{data.status === 'denied' ? '无权限' : '数据不可用'}</span>}
      {!expanded && query && <span className="mon-filter-chip" title={query}>已筛选</span>}
      {!!ids.length && <span className="mon-filter-chip" title={'GPU ' + ids.join('、')}>
        {ids.length > 4 ? '已选 ' + ids.length + ' 张卡' : 'GPU ' + ids.join('、')}
      </span>}
      <SampleTime data={data} at={at} ended={ended} inspecting={inspecting} />
      {actions?.canAct && expanded && <button className="icon-btn sm lp-refresh" ref={track} type="button"
        title="刷新进程" aria-label="刷新进程"
        aria-busy={commands.busy === 'refresh'} aria-disabled={!!commands.busy}
        onKeyDown={e => { if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault() }}
        onClick={e => { if (e.detail <= 1 && !commands.busy) void commands.refresh() }}>
        <RefreshCw size={15} className={commands.busy === 'refresh' ? 'sv-spin' : ''} />
      </button>}
      <label hidden={!expanded} className="input sv-field-search lp-search" title="多个关键词用空格分隔，精确匹配可用 user:用户名 或 pid:编号">
        <Search size={15} />
        <input ref={field} type="search" aria-label="筛选用户、PID 或进程" placeholder="筛选用户、PID 或进程"
          maxLength={160} autoComplete="off" spellCheck={false} value={query} readOnly={!usable}
          aria-disabled={!usable} onChange={e => setQuery(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'ArrowDown' && !e.nativeEvent.isComposing && rows.length) {
              e.preventDefault()
              focusInView(root.current?.querySelector('.mon-proc-row'))
              return
            }
            if (e.key !== 'Escape') return
            e.stopPropagation()
            if (!e.nativeEvent.isComposing) { e.preventDefault(); clear() }
          }} />
        {query && <button type="button" title="清空搜索" aria-label="清空搜索" onClick={clear}><X size={14} /></button>}
      </label>
    </header>
    {commands.notice && <div ref={notice} className={'lp-result' + (commands.notice.warning ? ' caution' : '')} tabIndex={-1}
      role={commands.notice.warning ? 'alert' : 'status'}>
      {commands.busy === 'ending' && <LoaderCircle size={15} className="sv-spin" />}
      <span>{commands.notice.text}</span>
      {!commands.busy && <IconButton className="sm" label="关闭进程操作提示" onClick={() => {
        commands.dismiss()
        focusInView(toggle.current)
      }}><X size={14}/></IconButton>}
    </div>}
    <div id={body} hidden={!expanded}>
      <ProcessTable rows={rows} order={order} sort={sort} scope={JSON.stringify([cardKey, query, order])}
        shown={active && expanded && usable} inspect={inspect} context={actions ? context : undefined} track={track} />
      {!rows.length && <div className={'lp-empty' + (!usable ? ' lp-caution' : '')}>
        {!usable && <CircleAlert size={16} />}
        <span>{reason}</span>
        {noMatches && <button type="button" className="btn sm" onClick={clear}>清除筛选</button>}
      </div>}
    </div>
    {active && menu && <ProcessMenu anchor={menu} close={closeMenu} reason={commands.blocked(menu.detail)} open={verify => {
      closeMenu()
      setDetail(menu.detail)
      if (verify) void commands.prepare(menu.detail)
    }} />}
    {active && detail && <ProcessDialog detail={detail} commands={commands} close={closeDialog} />}
  </section>
}
