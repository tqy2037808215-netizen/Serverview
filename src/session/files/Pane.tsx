import {
  memo, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type DragEvent, type KeyboardEvent, type Ref,
} from 'react'
import {
  ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Check, ChevronRight, CloudOff, FolderOpen,
  ArrowDownWideNarrow, House, Link2, LoaderCircle, MoreHorizontal, PencilLine, RefreshCw, Search, Server, X,
} from 'lucide-react'
import { IconButton } from '../../ui'
import { FileGlyph, FileName, HostGlyph } from '../../files/controls'
import { displaySize } from '../../viewer/content'
import { modified } from '../../viewer/Preview'
import { useDesktopOptions } from '../options'
import type { FileItem, Side } from '../types'
import { sortLabels, type Browser, type Sort } from './browser'
import { useFileHint } from './Hint'
import { absolute, childPath, errorText, parseInput } from './paths'

export type Command = 'device' | 'pick' | 'connect' | 'open' | 'edit' | 'copy' | 'insert' | 'transfer'
  | 'rename' | 'move' | 'delete' | 'new' | 'path' | 'filter' | 'refresh' | 'home'
export type PendingDrag = { side: Side; key: string; dir: string; entries: FileItem[] }
export type PaneRef = { path: () => void; filter: () => void; focus: () => void; focusPane: () => void }
type Props = {
  ref: Ref<PaneRef>
  browser: Browser
  active: boolean
  focused: boolean
  closed: boolean
  togglePane: () => void
  blocked: boolean
  rootLocked: boolean
  allowRetry: boolean
  retrying: boolean
  focus: () => void
  run: (command: Command, entries?: FileItem[]) => void
  menu: (x: number, y: number, entries: FileItem[]) => void
  drag: PendingDrag | null
  startDrag: (drag: PendingDrag | null) => void
  drop: (path: string) => void
}

type Position = { offset: number; name?: string }
type Grid = {
  rows: FileItem[]
  cursor: number
  follow: boolean
  offsets: Map<string, Position>
}

function listPosition(el: HTMLElement, height = Number.parseFloat(getComputedStyle(el).getPropertyValue('--row')) || 42) {
  return {
    start: Math.max(0, Math.floor(el.scrollTop / height) - 6),
    end: Math.ceil((el.scrollTop + el.clientHeight) / height) + 6,
    height,
  }
}

function inViewport(el: HTMLElement, index: number, height: number) {
  return index >= 0 && index * height >= el.scrollTop - 1 &&
    (index + 1) * height <= el.scrollTop + el.clientHeight + 1
}

// Keep only names and fractional row offsets in the navigation cache. The
// observer sees the latest list, never a retired session's render closure.
function fitGrid(el: HTMLElement, grid: Grid, key: string, update: (range: ReturnType<typeof listPosition>) => void) {
  if (!el.clientHeight) return
  const { height } = listPosition(el)
  const saved = grid.offsets.get(key)
  let row = saved?.offset || 0
  if (saved?.name && grid.rows[Math.floor(row)]?.name !== saved.name) {
    const located = grid.rows.findIndex(entry => entry.name === saved.name)
    if (located >= 0) row = located + row % 1
  }
  const target = grid.follow && grid.cursor >= 0
    ? Math.max((grid.cursor + 1) * height - el.clientHeight, Math.min(row * height, grid.cursor * height))
    : row * height
  if (Math.abs(target - el.scrollTop) > 0.5) el.scrollTop = target
  update(listPosition(el, height))
}

function breadcrumb(root: string, path: string) {
  const result = [{ name: root, path: '/' }]
  for (const name of path.split('/').filter(Boolean)) result.push({ name, path: childPath(result.at(-1)!.path, name) })
  return result
}

// Keep the root and the last component visible. Middle directories collapse
// only when needed, with every ancestor still reachable from the picker.
const maxCrumbs = 64
function fitRemotePath(container: HTMLElement, forced: boolean) {
  const room = container.getBoundingClientRect().width
  if (!room) return
  const parts = Array.from(container.querySelectorAll<HTMLElement>('.fm-crumb'))
  const picker = container.querySelector<HTMLElement>('.fm-crumb-overflow')
  if (!picker) return
  // Measure natural widths in one layout pass. Hiding a breadcrumb and
  // reading scrollWidth for each directory would reflow on every step.
  picker.hidden = false
  for (const item of parts) item.hidden = false
  container.classList.add('is-measuring')
  const widths = parts.map(item => item.getBoundingClientRect().width)
  const pickerWidth = picker.getBoundingClientRect().width
  container.classList.remove('is-measuring')
  let total = widths.reduce((a, b) => a + b, 0)
  if (!forced && (total <= room || parts.length < 3)) {
    picker.hidden = true
    return
  }
  total += pickerWidth
  for (let index = 1; index < parts.length - 1 && total > room; index++) {
    total -= widths[index]
    parts[index].hidden = true
  }
}

function fileType(entry: FileItem) {
  if (entry.kind === 'dir') return '文件夹'
  if (entry.kind === 'link') return '链接'
  const dot = entry.name.lastIndexOf('.')
  if (dot < 1 || dot === entry.name.length - 1) return '文件'
  return entry.name.slice(dot + 1).toUpperCase()
}

// Reuse the expensive, presentation-only cells across selection and scroll
// changes. Events stay on the live row, with the current grants and selection.
const EntryName = memo(function EntryName({ entry, latest }: { entry: FileItem; latest: boolean }) {
  return <>
    {entry.kind === 'link' ? <Link2 size={18} /> : <FileGlyph entry={{ kind: entry.kind, name: entry.name }} />}
    <FileName name={entry.name} directory={entry.kind === 'dir'} />
    {latest && <small className="fm-latest" title="该目录最新的 Safetensors 文件">最新</small>}
  </>
})

const EntryColumns = memo(function EntryColumns({ entry }: { entry: FileItem }) {
  const time = entry.mtime > 0 ? modified(entry.mtime) : '—'
  return <>
    <span className="rf-kind">{fileType(entry)}</span>
    <span className="fm-col-bytes">{entry.kind === 'file' ? displaySize(entry.bytes) : '—'}</span>
    <span className="fm-col-mtime" title={time}>{time === '—' ? time : <>
      <span className="rf-long-date">{time.slice(0, 5)}</span>{time.slice(5, 16)}
      <span className="rf-long-date">{time.slice(16)}</span>
    </>}</span>
  </>
})

export function BrowserPane({ ref, browser, active, focused, closed, togglePane, blocked, rootLocked, allowRetry, retrying, focus, run, menu, drag, startDrag, drop }: Props) {
  const { target, view, rows, selected, cursor, current, usable } = browser
  const local = target.side === 'local'
  const region = useRef<HTMLElement>(null)
  const placeholderAction = useRef<HTMLButtonElement>(null)
  const paneName = local ? '本机' : '远程'
  const { path, busy, error, query } = view
  const canAct = active && usable && !blocked
  const canNavigate = active && target.ready && !busy && !blocked
  const { options } = useDesktopOptions()
  const hint = useFileHint(options.fileHints && canAct && !drag, rows, target.display)
  const label = local ? '本机' : target.title
  const list = useRef<HTMLDivElement>(null)
  const crumbContainer = useRef<HTMLDivElement>(null)
  const focusAfterReveal = useRef(false)
  const address = useRef<HTMLInputElement>(null)
  const filter = useRef<HTMLInputElement>(null)
  const [editing, edit] = useState(false)
  const [input, setInput] = useState('')
  const [pathError, setPathError] = useState('')
  const [destination, setDestination] = useState('')
  const [range, updateRange] = useState({ start: 0, end: 50, height: 42 })
  function setRange(next: typeof range) {
    updateRange(prev => prev.start === next.start && prev.end === next.end && prev.height === next.height ? prev : next)
  }
  const grid = useRef<Grid>({ rows: [], cursor: -1, follow: false, offsets: new Map() })
  const key = JSON.stringify([target.key, path, query, view.sort, view.ascending])
  const listId = 'rf-list-' + target.side
  const ids = useMemo(() => new Set(view.selected), [view.selected])
  const full = absolute(target, path)
  const all = rows.length > 0 && selected.length === rows.length
  const skipped = view.skipped > 0 && <small className="rf-skipped" role="status"
    title="这些项目含不受支持的名称，未列出，也不会被全选。">{view.skipped} 项名称不受支持</small>
  const trail = useMemo(() => breadcrumb(target.root, path), [target.root, path])
  const levels = target.absoluteRemote ? maxCrumbs : 3
  useLayoutEffect(() => {
    const el = crumbContainer.current
    if (!active || !el || !target.ready || !target.absoluteRemote || editing) return
    const fit = fitRemotePath.bind(null, el, trail.length > maxCrumbs)
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(el)
    return observer.disconnect.bind(observer)
  }, [active, editing, target.ready, target.absoluteRemote, trail])
  const latest = useMemo(() => view.entries.reduce<FileItem | null>((best, entry) =>
    entry.kind === 'file' && /\.safetensors$/i.test(entry.name) && entry.mtime > (best?.mtime || 0) ? entry : best,
  null), [view.entries])
  const virtual = rows.length > 150
  const first = virtual ? Math.min(range.start, Math.max(0, rows.length - 1)) : 0
  const visible = virtual ? rows.slice(first, Math.max(first + 1, range.end)) : rows

  function place(index: number) {
    const el = list.current
    if (!el?.clientHeight || index < 0) return
    const height = listPosition(el).height
    el.scrollTop = Math.max((index + 1) * height - el.clientHeight, Math.min(el.scrollTop, index * height))
  }
  function focusList() {
    const el = list.current
    if (!el) return
    // A direct click can select a row in a collapsed pane. It cannot receive
    // DOM focus until the parent commits the new active side.
    if (!focused && !el.clientWidth) focusAfterReveal.current = true
    else el.focus({ preventScroll: true })
  }
  useLayoutEffect(() => {
    if (!focusAfterReveal.current) return
    focusAfterReveal.current = false
    if (focused && active && canAct) {
      list.current?.focus({ preventScroll: true })
      place(current)
    }
  })
  function startPath() {
    if (!target.ready || blocked) return
    setInput(full)
    setPathError('')
    edit(true)
    if (editing) address.current?.select()
  }
  useImperativeHandle(ref, () => ({
    path: startPath,
    filter: () => filter.current?.select(),
    focus: () => { focusList(); place(current) },
    focusPane: () => (list.current ?? placeholderAction.current ?? region.current)?.focus({ preventScroll: true }),
  }))
  useLayoutEffect(() => {
    // Resume only the focus that we put on a loading pane. Do not steal
    // focus when the user has already moved to another control.
    if (active && region.current === document.activeElement) {
      (list.current ?? placeholderAction.current)?.focus({ preventScroll: true })
    }
  }, [active, target.ready, target.opening, target.fileError])
  useLayoutEffect(() => {
    if (editing) address.current?.select()
  }, [editing])
  useLayoutEffect(() => {
    edit(false)
    setPathError('')
    setDestination('')
  }, [target.key, target.ready, active, path])
  useLayoutEffect(() => {
    if (!drag) setDestination('')
  }, [drag])
  const chosen = ids.has(cursor)
  useLayoutEffect(() => {
    grid.current.rows = rows
    grid.current.cursor = current
    if (!chosen) grid.current.follow = false
    else if (list.current?.clientHeight) {
      grid.current.follow = inViewport(list.current, current, listPosition(list.current).height)
    }
  }, [rows, current, chosen])
  useLayoutEffect(() => {
    const el = list.current
    if (!active || !el) return
    const fit = fitGrid.bind(null, el, grid.current, key, setRange)
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(el)
    if (el.firstElementChild) observer.observe(el.firstElementChild)
    return observer.disconnect.bind(observer)
  }, [active, key, view.loaded, target.ready, rows])
  function context(x: number, y: number, entry?: FileItem) {
    if (!canAct) return
    const selection = entry ? (ids.has(entry.name) ? selected : [entry]) : []
    if (selection !== selected) browser.select(selection.map(e => e.name))
    menu(x, y, selection)
  }
  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    if (!canAct || e.nativeEvent.isComposing || e.keyCode === 229 || e.altKey || e.target !== e.currentTarget) return
    const ctrl = e.ctrlKey || e.metaKey
    if (['ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
      const count = Math.max(1, Math.floor(e.currentTarget.clientHeight / range.height) - 1)
      const offset = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : e.key === 'PageUp' ? -count : count
      const index = Math.min(rows.length - 1, Math.max(0, e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1 : current + offset))
      if (rows[index]) {
        if (ctrl && !e.shiftKey) browser.select(view.selected, rows[index].name, view.anchor)
        else browser.choose(rows[index].name, ctrl, e.shiftKey)
        place(index)
      }
    } else if (e.key === 'Escape') browser.select([])
    else if (e.key === ' ' && cursor) browser.choose(cursor, true, e.shiftKey)
    else if (e.key === 'Enter' && !ctrl && rows[current]) run('open', [rows[current]])
    else return
    e.preventDefault()
    e.stopPropagation()
  }
  function header(sort: Sort) {
    return <button type="button" className={'fm-sort fm-col-' + sort} onClick={() => browser.sortBy(sort)}
      aria-label={'按' + sortLabels[sort] + '排序'}>{sortLabels[sort]}
      {view.sort === sort && (view.ascending ? <ArrowUp size={13} /> : <ArrowDown size={13} />)}
    </button>
  }
  function landing(e: DragEvent) {
    return (e.target as HTMLElement).closest<HTMLElement>('[data-rf-directory]')?.dataset.rfDirectory || path
  }
  const accept = drag && drag.side !== target.side && canAct
  const serviceIssue = !!target.fileError
  const starting = target.opening || (!local && retrying)
  return <section ref={region} tabIndex={-1} data-side={target.side} aria-label={local ? '本机文件' : '远程文件'} aria-busy={busy || starting}
    className={'fm-pane panel rf-pane' + (target.ready ? ' rf-browser' : ' rf-placeholder') +
      (focused ? ' is-current' : '') + (accept && destination ? ' is-drop' : '')}
    onPointerDownCapture={e => { if (!(e.target as Element).closest('.rf-pane-toggle')) focus() }}
    onFocusCapture={e => { if (!e.target.closest('.rf-pane-toggle')) focus() }}
    onClickCapture={e => { if (!(e.target as Element).closest('.rf-pane-toggle')) focus() }}
    onDoubleClickCapture={focus} onContextMenuCapture={focus} onDragStartCapture={focus}
    onKeyDownCapture={hint.clear}
    onDragOver={e => {
      e.preventDefault()
      e.dataTransfer.dropEffect = accept ? 'copy' : 'none'
      if (accept) setDestination(landing(e))
    }}
    onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDestination('') }}
    onDrop={e => {
      e.preventDefault()
      setDestination('')
      if (accept) drop(landing(e))
    }}>
    {target.ready && <div className="fm-pane-head">
      <span className={'fm-endpoint' + (local ? ' local' : '')}>
        <HostGlyph local={local} />{local ? '本机' : '远程'}
      </span>
      <h3 title={local ? target.root : label}>{local ? 'Windows' : label}</h3>
      {!local && <span className="rf-location" title={target.account}><bdi>{target.account}</bdi></span>}
      <label className="fm-filter input">
        <Search size={15} />
        <input ref={filter} value={query} spellCheck={false} aria-label={'筛选' + label + '文件'} placeholder="筛选文件"
          onChange={e => browser.filter(e.target.value)} onKeyDown={e => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === 'Escape') { browser.filter(''); focusList() }
            if (e.key === 'ArrowDown' || e.key === 'Enter') {
              e.preventDefault()
              if (rows[0]) browser.choose(rows[0].name)
              focusList()
              place(0)
            }
          }} />
        {query && <button aria-label="清空筛选" onClick={() => { browser.filter(''); filter.current?.focus() }}><X size={14} /></button>}
      </label>
      {local && <IconButton label={rootLocked ? '传输中无法更换本机目录' : '更换本机目录'} className="sm rf-pick"
        disabled={rootLocked || blocked} onClick={() => run('pick')}><FolderOpen size={16} /></IconButton>}
      {!local && path !== target.homePath && <IconButton label="主目录" className="sm"
        disabled={!canNavigate} onClick={() => run('home')}><House size={16} /></IconButton>}
      <IconButton label="刷新目录" className="sm" disabled={busy || blocked} onClick={() => run('refresh')}>
        {busy ? <LoaderCircle size={16} className="rf-spin" /> : <RefreshCw size={15} />}
      </IconButton>
      <IconButton className="sm rf-pane-toggle rf-close-pane" label={'关闭' + paneName + '窗格'}
        title={'关闭' + paneName + '窗格，保留目录和传输'} disabled={blocked}
        onClick={e => { if (e.detail < 2) togglePane() }}><X size={16} /></IconButton>
    </div>}
    {closed ? <div className="fm-empty rf-empty rf-closed">
      <div className="rf-empty-icon">{local ? <FolderOpen /> : <Server />}</div>
      <div className="rf-empty-text">
        <b>{paneName}文件</b>
        <p title={full}>{local ? full : label + ' · ' + full}</p>
      </div>
      <button type="button" ref={placeholderAction} className="btn rf-pane-toggle" disabled={blocked}
        title={'重新打开' + paneName + '窗格 · ' + full}
        onClick={e => { if (e.detail < 2) togglePane() }}>显示{paneName}窗格</button>
    </div> : !target.ready ? <div className={'fm-empty rf-empty' + (serviceIssue ? ' is-error' : '')}>
      <div className="rf-empty-icon">{local ? <FolderOpen /> : starting ? <LoaderCircle className="rf-spin" />
        : target.host ? <CloudOff /> : <Server />}</div>
      <div className="rf-empty-text">
        <b title={target.fileError}>{local ? '本机文件' : starting ? '正在打开远程目录…' : serviceIssue ? '文件服务不可用'
          : target.host ? '远程连接已断开' : '远程文件'}</b>
        <p title={target.fileError}>{local ? '选择一个文件夹，浏览本机文件或与服务器传输。'
          : starting ? target.title : serviceIssue ? target.title + ' · ' + target.fileError
            : target.host ? target.title + ' · 连接后可继续浏览远程文件。' : '通过 SSH 连接服务器，浏览和编辑远程文件。'}</p>
      </div>
      {(!starting || serviceIssue) && <button ref={placeholderAction} className="btn" type="button" disabled={blocked || starting || (local && rootLocked)}
        onClick={() => run(local ? 'pick' : serviceIssue && allowRetry ? 'refresh' : 'connect')}>
        {local ? '选择目录' : serviceIssue && allowRetry ? retrying ? '重试中…' : '重试文件服务' : '连接服务器'}
      </button>}
    </div> : <>
      <div className="fm-navigation">
        {(!!view.back.length || !!view.forward.length) && <>
          <IconButton label="后退" className="sm" disabled={!canNavigate || !view.back.length} onClick={() => { browser.navigate('back'); focusList() }}><ArrowLeft size={16} /></IconButton>
          <IconButton label="前进" className="sm fm-forward" disabled={!canNavigate || !view.forward.length} onClick={() => { browser.navigate('forward'); focusList() }}><ArrowRight size={16} /></IconButton>
        </>}
        {path !== '/' && <IconButton label="上级目录" className="sm" disabled={!canNavigate} onClick={() => { browser.navigate('up'); focusList() }}><ArrowUp size={16} /></IconButton>}
        {editing ? <form className="fm-address input" onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) edit(false) }}
          onSubmit={e => {
            e.preventDefault()
            try {
              const next = parseInput(target, path, input)
              edit(false)
              void browser.load(next)
              focusList()
            } catch (error) { setPathError(errorText(error)); address.current?.focus() }
          }}>
          <input ref={address} aria-label="目录路径" value={input} spellCheck={false}
            title={target.absoluteRemote ? '输入绝对路径或相对路径，~ 表示主目录' : full}
            onChange={e => { setInput(e.target.value); setPathError('') }}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) {
                if (e.key === 'Enter') e.preventDefault()
                return
              }
              if (e.key === 'Escape') { edit(false); focusList() }
            }} />
          <button aria-label="转到路径"><Check size={15} /></button>
          <button aria-label="取消编辑" type="button" onClick={() => edit(false)}><X size={15} /></button>
        </form> : <div className="fm-breadcrumbs" title={full}
          onClick={e => { if (!(e.target as Element).closest('button, select')) startPath() }}>
          <div className={'fm-crumb-scroll' + (target.absoluteRemote ? ' rf-absolute' : '')} ref={crumbContainer}
            role="navigation" aria-label={label + '目录层级'}>
            <div className="fm-crumb-overflow" hidden={trail.length <= levels}>
              {!target.absoluteRemote && <ChevronRight size={12} />}<MoreHorizontal size={15} />
              <select value="" aria-label="跳转到上级目录" disabled={blocked}
                onChange={e => { void browser.load(e.target.value); focusList() }}>
                <option disabled value="">上级目录</option>
                {trail.slice(0, -1).map(item => <option value={item.path} key={item.path}>{absolute(target, item.path)}</option>)}
              </select>
            </div>
            {trail.map((item, i) => (i === 0 || i > trail.length - levels) && <div className="fm-crumb" key={item.path}>
              {target.absoluteRemote ? i > 1 && <span aria-hidden="true">/</span> : i > 0 && <ChevronRight size={12} />}
              <button type="button" title={absolute(target, item.path)} disabled={blocked}
                aria-current={item.path === path ? 'page' : undefined}
                onClick={() => {
                  if (item.path === path) startPath()
                  else { void browser.load(item.path); focusList() }
                }}>{item.name}</button>
            </div>)}
          </div>
          <IconButton label="编辑路径" className="sm" onClick={startPath} disabled={blocked}><PencilLine size={14} /></IconButton>
        </div>}
      </div>
      {(editing && pathError || error) && <p className="fm-path-error fm-error" role="alert">
        {editing && pathError || error}
        {error && !editing && <button disabled={!canNavigate} onClick={() => { browser.navigate('retry'); focusList() }}>
          {view.failed?.path === path ? '重试读取' : '重试打开'}
        </button>}
      </p>}
      <div className="fm-grid fm-head">
        <input type="checkbox" aria-label={'全选' + label + '文件'} checked={all} disabled={!canAct || !rows.length}
          ref={el => { if (el) el.indeterminate = selected.length > 0 && !all }}
          onChange={() => browser.select(all ? [] : rows.map(e => e.name))} />
        <div className="fm-sort-name">
          {header('name')}
          {skipped}
          <label className="rf-sort-small" title={'按' + sortLabels[view.sort] + (view.ascending ? '升序' : '降序')}>
            <ArrowDownWideNarrow size={15} />排序
            <select className="fm-sort-select" aria-label="排序方式" value={view.sort + (view.ascending ? '-' : '+')}
              onChange={e => browser.sortBy(e.target.value.slice(0, -1) as Sort, e.target.value.endsWith('-'))}>
              {Object.entries(sortLabels).flatMap(([field, label]) => ['-', '+'].map(suffix =>
                <option value={field + suffix} key={field + suffix}>{'按' + label + (suffix === '-' ? ' ↑' : ' ↓')}</option>))}
            </select>
          </label>
        </div>
        <span className="rf-kind">类型</span>
        {header('bytes')}{header('mtime')}
      </div>
      <div ref={list} id={listId} className="fm-list" role="listbox" aria-multiselectable tabIndex={0}
        aria-label={label + '文件列表'} aria-activedescendant={current < first || current >= first + visible.length ? undefined : listId + '-' + current}
        onScroll={e => {
          const el = e.currentTarget
          if (!el.clientHeight) return
          const next = listPosition(el)
          const saved = grid.current.offsets
          const expected = Math.min((saved.get(key)?.offset || 0) * next.height, el.scrollHeight - el.clientHeight)
          if (Math.abs(el.scrollTop - expected) > 0.5) {
            const offset = el.scrollTop / next.height
            saved.set(key, { offset, name: rows[Math.floor(offset)]?.name })
            grid.current.follow = chosen && inViewport(el, current, next.height)
          }
          if (saved.size > 64) saved.delete(saved.keys().next().value!)
          if (virtual) setRange(next)
        }}
        onClick={e => { if (e.target === e.currentTarget) browser.select([]) }}
        onContextMenu={e => { e.preventDefault(); context(e.clientX, e.clientY) }} onKeyDown={onKey}>
        {rows.length > 0 && <div style={virtual ? { height: rows.length * range.height, paddingTop: first * range.height } : undefined}>
          {visible.map((entry, i) => {
            const checked = ids.has(entry.name)
            const directory = entry.kind === 'dir'
            const nextPath = childPath(path, entry.name)
            return <div role="option" aria-label={entry.name} aria-selected={checked} key={entry.name}
              aria-setsize={rows.length} aria-posinset={first + i + 1} id={listId + '-' + (first + i)}
              className={'fm-grid fm-row' + (entry.name === cursor ? ' is-cursor' : '') + (destination === nextPath ? ' is-target' : '')}
              draggable={canAct && entry.kind === 'file'} data-rf-directory={directory ? nextPath : undefined}
              onDragStart={e => {
                const entries = checked ? selected : [entry]
                if (!canAct || entries.some(e => e.kind !== 'file')) { e.preventDefault(); return }
                if (!checked) browser.choose(entry.name)
                e.dataTransfer.effectAllowed = 'copy'
                e.dataTransfer.setData('application/x-serverview-transfer', 'files')
                startDrag({ side: target.side, key: target.key, dir: path, entries })
              }}
              onDragEnd={() => startDrag(null)}
              onClick={e => { if (canAct) { browser.choose(entry.name, e.ctrlKey || e.metaKey, e.shiftKey); focusList() } }}
              onDoubleClick={e => { if (canAct && !e.ctrlKey && !e.metaKey && !e.shiftKey) run('open', [entry]) }}
              onContextMenu={e => { e.preventDefault(); e.stopPropagation(); context(e.clientX, e.clientY, entry) }}>
              <input type="checkbox" readOnly tabIndex={-1} aria-label={'选择 ' + entry.name} checked={checked} disabled={!canAct}
                onDoubleClick={e => e.stopPropagation()}
                onClick={e => { e.stopPropagation(); browser.choose(entry.name, true, e.shiftKey); focusList() }} />
              <div className="fm-row-name" onPointerEnter={e => hint.enter(e, entry, absolute(target, nextPath))}
                onPointerLeave={hint.clear} onPointerDown={hint.clear}>
                <EntryName entry={entry} latest={latest === entry} />
              </div>
              <EntryColumns entry={entry} />
              <IconButton label={'更多操作 ' + entry.name} className="sm fm-row-menu" tabIndex={-1} disabled={!canAct}
                onDoubleClick={e => e.stopPropagation()} onClick={e => {
                  e.stopPropagation()
                  const rect = e.currentTarget.getBoundingClientRect()
                  context(rect.right - 220, rect.bottom, entry)
                }}><MoreHorizontal size={16} /></IconButton>
            </div>
          })}
        </div>}
        {!rows.length && <div className="fm-empty">
          {busy ? <LoaderCircle className="rf-spin" size={22} /> : <FolderOpen size={24} />}
          <b>{busy ? '正在读取目录…' : error ? '暂时无法读取目录' : query ? '没有匹配的项目'
            : view.skipped ? '没有可显示的项目' : '目录为空'}</b>
          {!busy && (error ? <button className="btn sm" onClick={() => { void browser.load('/'); focusList() }}>返回根目录</button>
            : query ? <button className="btn sm" onClick={() => browser.filter('')}>清空筛选</button>
              : <button className="btn sm" disabled={blocked} onClick={() => run('new')}>新建目录</button>)}
        </div>}
      </div>
      <div className="fm-status">
        <span>{busy ? '读取中…' : (query ? rows.length + ' / ' : '') + view.entries.length + ' 项'}</span>
        {selected.length > 0 && <span>选中 {selected.length} 项{selected.every(e => e.kind === 'file')
          && <span className="rf-selected-size"> · {displaySize(selected.reduce((n, e) => n + e.bytes, 0))}</span>}</span>}
        {skipped}
        {selected.length === 1 && selected[0].kind !== 'link' && <button disabled={!canAct} onClick={() => run('open')}>
          {selected[0].kind === 'dir' ? '打开' : '预览'}<ChevronRight size={13} />
        </button>}
      </div>
    </>}
    {accept && destination && <div className="fm-drop-indicator">
      <b>{local ? '下载到本机' : '上传到 ' + target.title}</b><span>{absolute(target, destination)}</span>
    </div>}
    {hint.content}
  </section>
}
