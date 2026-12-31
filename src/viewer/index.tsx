import {
  useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState,
} from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowDown, ArrowUp, Box, Check, CircleAlert, Copy, Ellipsis, Eye, FileCode2, FileImage, FileText,
  Hash, Info, LoaderCircle, Maximize2, Minimize2, Pencil, RefreshCw, Save, SaveAll, Search, SquareDashed, SquareTerminal, WrapText, X,
} from 'lucide-react'
import { IconButton, Modal } from '../ui'
import { useDesktopOptions } from '../session/options'
import {
  checkWrite, displaySize, lineIndex, MAX_TEXT_BYTES, modeFor, readText, restoreText, searchText, weight,
} from './content'
import { Details, formatPreview, Media, modified, nameOnly } from './Preview'
import { markReading, restoreReading, reveal, Source, type Reading } from './Source'
import { ViewerMenu, type ViewerAction } from './Menu'
import type { FileViewerProps, ViewerFile } from './types'
import './viewer.css'

type Operation = 'save' | 'saveAs' | 'reload'
type Prompt = Operation | 'close' | 'details' | 'clipboard'
type Notice = { error: boolean; text: string }
type Menu = { x: number; y: number; selected: string }

function protectDraft(event: BeforeUnloadEvent) {
  event.preventDefault()
  event.returnValue = true
}

function documentText(file: ViewerFile) {
  const source = !weight(file.name) && !file.imageUrl && typeof file.text === 'string' &&
    file.text.length <= MAX_TEXT_BYTES && (file.bytes <= MAX_TEXT_BYTES || file.readOnlyReason)
  return source ? readText(file.text!, file.source === 'remote' ? '\n' : '\r\n') : null
}

function message(error: unknown) {
  return error instanceof Error && error.message ? error.message.slice(0, 400) : '操作未完成，请重试。'
}

function sameTarget(a: ViewerFile, b: ViewerFile) {
  return a.source === b.source && a.path === b.path && a.host === b.host
}

// A pretty-printed value can take several more lines at half width. Anchor
// one character near the start of the visible text, not a document ratio.
// Keep only the currently mounted preview, and don't disturb its selection.
function watchPreview(body: HTMLElement) {
  const table = body.querySelector<HTMLElement>('.fv-table-scroll')
  const view = table ?? body
  const page = view.querySelector<HTMLElement>('.fv-json, .fv-markdown, table') ?? view
  let width = view.clientWidth, height = view.clientHeight
  let top = view.scrollTop, left = view.scrollLeft
  let shownTop = top, shownLeft = left
  let anchor: Range | null = null
  let offset = 0, bottom = false
  function remember() {
    if (view.clientWidth !== width || view.clientHeight !== height) return
    if (shownTop === view.scrollTop && shownLeft === view.scrollLeft) return
    top = shownTop = view.scrollTop
    left = shownLeft = view.scrollLeft
    bottom = top > 0 && view.scrollHeight - height - top < 2
    anchor = null
    if (!top || bottom) return
    const bounds = view.getBoundingClientRect()
    const x = Math.max(bounds.left, page.getBoundingClientRect().left) + 42
    const y = bounds.top + Math.min(table ? 60 : 36, height / 2)
    const point = document.caretPositionFromPoint?.(x, y)
    if (!point || !page.contains(point.offsetNode) || point.offsetNode.nodeType !== Node.TEXT_NODE) return
    const range = document.createRange()
    range.setStart(point.offsetNode, point.offset)
    range.collapse(true)
    const rect = range.getBoundingClientRect()
    if (!rect.height) return
    anchor = range
    offset = rect.top - bounds.top
  }
  const observer = new ResizeObserver(() => {
    if (!view.clientHeight || !view.clientWidth || (width === view.clientWidth && height === view.clientHeight)) return
    width = view.clientWidth
    height = view.clientHeight
    if (bottom) view.scrollTop = view.scrollHeight
    else if (anchor) view.scrollTop += anchor.getBoundingClientRect().top - view.getBoundingClientRect().top - Math.min(height / 2, offset)
    else view.scrollTop = top
    view.scrollLeft = left
    shownTop = view.scrollTop
    shownLeft = view.scrollLeft
  })
  view.addEventListener('scroll', remember)
  observer.observe(view)
  return () => {
    observer.disconnect()
    view.removeEventListener('scroll', remember)
  }
}

export function FileViewer(props: FileViewerProps) {
  const { onSave, onSaveAs, onReload, onInsert, onClose, unavailable } = props
  // Keep the exact open/reloaded version as the save precondition. Parent
  // refreshes while the dialog is open must not replace a user's draft.
  const [file, setFile] = useState(props.file)
  const doc = useMemo(() => documentText(file), [file])
  const [draft, setDraft] = useState(() => doc?.text ?? '')
  const dirty = doc !== null && draft !== doc.text
  const writable = !!doc && !file.readOnlyReason && file.bytes <= MAX_TEXT_BYTES
  const canEdit = writable && !!(onSave || onSaveAs || unavailable)
  const clipboardOnly = !!unavailable && !onSaveAs
  const [editing, setEditing] = useState(!!props.startEditing && canEdit)
  const [plain, setPlain] = useState(false)
  // Each open document keeps its own line wrap setting through edits and reloads.
  const { options } = useDesktopOptions()
  const [wrap, setWrap] = useState(options.wrapText)
  const [cursor, setCursor] = useState('')
  const [menu, setMenu] = useState<Menu | null>(null)
  const [prompt, setPrompt] = useState<Prompt | null>(null)
  const [operation, setOperation] = useState<Operation | null>(null)
  const [inserting, setInserting] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [maximized, setMaximized] = useState(false)
  const [tool, setTool] = useState<'search' | 'line' | null>(null)
  const search = tool === 'search'
  const [lineInput, setLineInput] = useState('')
  const [query, setQuery] = useState('')
  const [hit, setHit] = useState(0)
  const [jump, setJump] = useState(0)
  const dialog = useRef<HTMLDialogElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  const find = useRef<HTMLInputElement>(null)
  const lineField = useRef<HTMLInputElement>(null)
  const requestedFocus = useRef<'content' | 'search' | 'line' | null>(null)
  const pendingLine = useRef<number | null>(null)
  const reading = useRef<Reading | null>(null)
  const copyFallback = useRef('')
  const moving = useRef(false)
  const outside = useRef(false)
  const sequence = useRef(0)
  const lastJump = useRef(0)
  const title = useId()
  const lineHint = useId()
  const busy = operation !== null || inserting
  const kind = modeFor(file.name)
  const format = !!doc && kind !== 'source' && !editing && !plain
  const preview = useMemo(() => format ? formatPreview(kind, draft, file.name) : null, [format, kind, draft, file.name])
  const raw = !!doc && !preview?.view
  const index = useMemo(() => lineIndex(draft), [draft])
  const validLine = /^\d+$/.test(lineInput) && Number(lineInput) >= 1 && Number(lineInput) <= index.count
  const hits = useMemo(() => searchText(draft, search ? query : ''), [draft, query, search])
  const position = Math.max(0, Math.min(hit, hits.length - 1))
  const notifyDirty = useEffectEvent((value: boolean) => props.onDirtyChange?.(value))
  const fail = (text: string) => setNotice({ text, error: true })
  const success = (text: string) => setNotice({ text, error: false })
  const focusContent = () => { requestedFocus.current = 'content' }

  useLayoutEffect(() => {
    const el = dialog.current!
    el.showModal()
    focusContent()
    return () => { sequence.current++; el.close() }
  }, [])
  useLayoutEffect(() => {
    notifyDirty(dirty || operation !== null)
    if (!dirty && !operation) return
    window.addEventListener('beforeunload', protectDraft)
    return () => window.removeEventListener('beforeunload', protectDraft)
  }, [dirty, operation])
  // Never reuse a confirmation for a different action (e.g. Enter on a
  // remote overwrite becoming local save-as when the connection drops).
  useLayoutEffect(() => {
    if (prompt === 'save' || prompt === 'reload' || prompt === 'close') dismiss()
  }, [unavailable])
  useEffect(() => () => notifyDirty(false), [])
  useEffect(() => {
    if (!notice || notice.error) return
    const timeout = window.setTimeout(() => setNotice(null), 2400)
    return () => window.clearTimeout(timeout)
  }, [notice])
  useLayoutEffect(() => {
    if (jump === lastJump.current) return
    lastJump.current = jump
    if (search && hits.length && field.current) {
      reading.current = null
      reveal(field.current, index, hits[position], query.length)
      const { line, column } = index.locate(hits[position])
      setCursor('行 ' + line + '，列 ' + column)
    }
  }, [jump, hits, position, query, index, search])

  // Hand off focus in the same commit that removes the menu, prompt or search
  // bar. Waiting for a paint leaves keyboard events targeting document.body
  // and lets an old callback steal focus from the next interaction.
  useLayoutEffect(() => {
    const request = requestedFocus.current
    requestedFocus.current = null
    if (menu || prompt || !dialog.current?.open || document.querySelector('dialog[open]:not(.fv-dialog)')) return
    const input = request === 'search' ? find.current : request === 'line' ? lineField.current : null
    if (input) {
      input.focus({ preventScroll: true })
      input.select()
      return
    }
    if (request || document.activeElement === document.body || document.activeElement === dialog.current) {
      const el = raw ? field.current : content.current
      el?.focus({ preventScroll: true })
    }
    if (pendingLine.current !== null && raw && field.current) {
      const line = pendingLine.current
      pendingLine.current = null
      reading.current = null
      reveal(field.current, index, index.startOf(line), 0)
      setCursor('行 ' + line + '，列 1')
      if (!notice?.error) success('已定位到第 ' + line + ' 行')
    }
  })
  useLayoutEffect(() => { reading.current = null }, [file, draft, raw, wrap])
  useLayoutEffect(() => {
    if (!raw && content.current) return watchPreview(content.current)
  }, [file, preview, raw])
  useLayoutEffect(() => {
    const el = raw && field.current
    if (el && reading.current) restoreReading(el, reading.current, index)
  }, [maximized])

  function toggleSize() {
    if (moving.current || prompt) return
    const el = raw && field.current
    if (el) reading.current = markReading(el, reading.current, index)
    setMenu(null)
    setMaximized(value => !value)
    if (document.activeElement !== find.current && document.activeElement !== lineField.current) focusContent()
  }
  function closeTool() {
    setTool(null)
    focusContent()
  }
  function escape() {
    if (moving.current || prompt) return
    if (menu) { setMenu(null); focusContent() }
    else if (tool) closeTool()
    else if (maximized) toggleSize()
    else close()
  }

  function close() {
    if (moving.current) return
    if (menu) { setMenu(null); focusContent(); return }
    if (dirty) setPrompt('close')
    else onClose()
  }
  function dismiss() {
    copyFallback.current = ''
    setPrompt(null)
    focusContent()
  }
  function toggleEditing() {
    if (!canEdit || moving.current) return
    setMenu(null)
    setEditing(!editing)
    setPlain(false)
    setTool(null)
    focusContent()
  }
  function selection() {
    if (raw && field.current) return draft.slice(field.current.selectionStart, field.current.selectionEnd)
    const range = window.getSelection()
    return range && content.current?.contains(range.anchorNode) && content.current?.contains(range.focusNode)
      ? range.toString() : ''
  }
  function selectAll() {
    if (raw) {
      field.current?.focus()
      field.current?.select()
    } else if (content.current) {
      window.getSelection()?.selectAllChildren(content.current)
    }
  }
  async function copy(value: string, label: string) {
    if (moving.current) return
    const token = ++sequence.current
    try {
      await navigator.clipboard.writeText(value)
      if (token === sequence.current) success('已复制' + label)
    } catch {
      if (token !== sequence.current || document.querySelector('dialog[open]:not(.fv-dialog)')) return
      copyFallback.current = value
      setPrompt('clipboard')
    }
  }
  function showSearch() {
    if (!doc || moving.current) return
    const selected = selection()
    if (selected && selected.length <= 160 && !selected.includes('\n')) {
      setQuery(selected)
      setHit(0)
    }
    setTool('search')
    setPlain(true)
    setJump(n => n + 1)
    requestedFocus.current = 'search'
  }
  function showLine() {
    if (!doc || moving.current) return
    if (lineField.current) {
      lineField.current.focus()
      lineField.current.select()
      return
    }
    setLineInput(String(raw ? index.locate(field.current?.selectionEnd ?? 0).line : 1))
    setTool('line')
    requestedFocus.current = 'line'
  }
  function goToLine() {
    if (!validLine || !doc || moving.current) return
    pendingLine.current = Number(lineInput)
    setPlain(true)
    closeTool()
  }
  function step(n: number) {
    if (!hits.length) return
    setHit((position + n + hits.length) % hits.length)
    setJump(v => v + 1)
  }
  function wrapLines() {
    if (!doc || moving.current) return
    setMenu(null)
    setPlain(true)
    setWrap(v => !v)
    setJump(v => v + 1)
    focusContent()
  }
  async function insert() {
    if (!onInsert || dirty || moving.current) return
    const token = ++sequence.current
    moving.current = true
    setInserting(true)
    setNotice(null)
    try {
      await onInsert(file)
    } catch (error) {
      if (token === sequence.current) fail(message(error))
    } finally {
      if (token === sequence.current) {
        moving.current = false
        setInserting(false)
        focusContent()
      }
    }
  }
  function askSave(asCopy = false) {
    if (!canEdit || moving.current || (!dirty && !asCopy)) return
    if (clipboardOnly) { copyDraft(); return }
    if (asCopy && !onSaveAs) return
    setPrompt(asCopy || !onSave ? 'saveAs' : 'save')
  }
  function copyDraft() {
    if (!doc || moving.current) return
    dismiss()
    void copy(restoreText(doc, draft), '草稿')
  }
  async function perform(action: Operation, closeAfter = false) {
    if (moving.current) return
    const write = action === 'saveAs' ? onSaveAs : onSave
    if (action === 'reload' ? !onReload : !doc || !canEdit || !write) return
    const token = ++sequence.current
    moving.current = true
    setMenu(null)
    setPrompt(null)
    setNotice(null)
    setOperation(action)
    try {
      const text = action === 'reload' ? null : restoreText(doc!, draft)
      if (text !== null) checkWrite(text, file.encoding)
      const next = text === null ? await onReload!() : await write!(text, file)
      if (sequence.current !== token) return
      if (action !== 'saveAs' && !sameTarget(file, next)) throw new Error('目标文件已变化，请重新核对主机与路径。')
      if (text !== null && next.text !== text) throw new Error('保存结果与草稿不一致，请重新核对文件。')
      const nextDoc = documentText(next)
      if (text !== null && !nextDoc) throw new Error('无法确认保存后的文本内容，请核对文件。')
      setFile(next)
      setDraft(nextDoc?.text ?? '')
      if (!nextDoc || next.readOnlyReason) setEditing(false)
      setTool(null)
      setQuery('')
      setCursor('')
      if (closeAfter) onClose()
      else success(action === 'reload' ? '已重新载入' : action === 'saveAs' ? '已另存副本' : '已保存')
    } catch (error) {
      const reason = message(error)
      if (sequence.current === token) fail(reason + (dirty && !reason.includes('保留') ? ' 草稿已保留。' : ''))
    } finally {
      if (sequence.current === token) {
        moving.current = false
        setOperation(null)
        focusContent()
      }
    }
  }
  const actions: (ViewerAction | null)[] = []
  if (doc) {
    if (kind !== 'source' && !editing) actions.push({
      label: plain ? '格式化预览' : '查看原文', icon: plain ? <Eye size={15} /> : <FileCode2 size={15} />,
      onClick: () => { setPlain(!plain); closeTool() },
    })
    actions.push(
      { label: '查找', icon: <Search size={15} />, onClick: showSearch },
      { label: '转到行', icon: <Hash size={15} />, onClick: showLine },
      { label: wrap ? '取消自动换行' : '自动换行', icon: <WrapText size={15} />, onClick: wrapLines },
      { label: '全选', icon: <SquareDashed size={15} />, onClick: selectAll },
    )
    if (menu?.selected) actions.push({
      label: '复制选区', icon: <Copy size={15} />, onClick: () => void copy(menu.selected, '选区'),
    })
    actions.push({
      label: file.bytes > MAX_TEXT_BYTES ? '复制预览文本' : '复制全文',
      icon: <Copy size={15} />, disabled: !draft, onClick: () => void copy(draft, '文本'),
    })
    if (canEdit) {
      actions.push(null, { label: editing ? '预览' : '编辑', icon: editing ? <Eye size={15} /> : <Pencil size={15} />, onClick: toggleEditing })
      if (onSave) actions.push({ label: '保存', icon: <Save size={15} />, disabled: !dirty, onClick: () => askSave() })
      if (onSaveAs) actions.push({ label: file.source === 'remote' ? '另存到本机…' : '另存为…', icon: <SaveAll size={15} />, onClick: () => askSave(true) })
    }
    actions.push(null)
  }
  if (onReload) actions.push({
    label: '重新载入', icon: <RefreshCw size={15} />, onClick: () => dirty ? setPrompt('reload') : void perform('reload'),
  })
  actions.push(
    { label: nameOnly(file) ? '复制文件名' : '复制路径', icon: <Copy size={15} />, onClick: () => void copy(file.path, nameOnly(file) ? '文件名' : '路径') },
    { label: '文件信息', icon: <Info size={15} />, onClick: () => setPrompt('details') },
  )
  if (onInsert) actions.push({
    label: '插入终端', icon: <SquareTerminal size={15} />, disabled: dirty, onClick: insert,
  })
  const Glyph = weight(file.name) ? Box : file.imageUrl ? FileImage : FileText
  const ext = /\.[a-z0-9]{1,16}$/i.exec(file.name)?.[0] || ''
  const offline = unavailable && (unavailable + (canEdit && (dirty || editing)
    ? clipboardOnly ? '，无法写回。请复制草稿后再关闭。' : '，无法写回。草稿可另存到本机。'
    : '，当前显示上次读取的内容。'))
  const detail = notice?.error ? notice.text : (doc && file.readOnlyReason) || preview?.issue
  const info = offline ? offline + (detail || '') : detail
  const compact = !file.imageUrl && (!doc || (!editing && draft.length < 1200 && index.count < 15))
  const label = editing ? '编辑文件' : '文件预览'
  const copyOnly = !onSave && !!onSaveAs
  const sourceLabel = file.source === 'remote' ? '远程文件' : '本机文件'
  return <>
    {createPortal(<dialog className={'sv-modal fv-dialog' + (compact ? ' fv-compact' : '') + (maximized ? ' fv-maximized' : '')}
      aria-labelledby={title} ref={dialog} onCancel={event => { event.preventDefault(); escape() }}
      onKeyDown={event => {
        // Repeated native cancel requests can close a dialog even when its
        // cancel event was prevented. Dismiss one layer per physical press,
        // keeping the editor mounted until a dirty draft is resolved.
        if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
        event.preventDefault()
        event.stopPropagation()
        if (!event.repeat) escape()
      }}
      onPointerDown={e => { outside.current = e.target === dialog.current }}
      onClick={e => { if (outside.current && e.target === dialog.current) close(); outside.current = false }}
      onContextMenu={e => {
        if (e.target === find.current || e.target === lineField.current) return
        e.preventDefault()
        if (!busy) setMenu({ x: e.clientX, y: e.clientY, selected: selection() })
      }}>
      <div className="fv-layout">
        <header className="fv-header" onMouseDown={e => {
          if (e.button === 0 && !(e.target as Element).closest('button')) e.preventDefault()
        }} onDoubleClick={e => {
          if (e.button === 0 && !(e.target as Element).closest('button')) toggleSize()
        }}>
          <span className="fv-symbol"><Glyph size={21} /></span>
          <div className="fv-heading">
            <h2 id={title}><span className="fv-name" title={file.name} dir="ltr"><span>{file.name.slice(0, file.name.length - ext.length)}</span>{ext && <span>{ext}</span>}</span>
              <span className="fv-label">{label}</span>{dirty && <span className="fv-dirty">未保存</span>}</h2>
            <div className="fv-where" title={sourceLabel + ' · ' + (file.displayHost ?? file.host) + ' · ' + file.path}>
              {file.source !== 'device' && <b>{sourceLabel}</b>}
              <span>{file.displayHost ?? file.host}</span><code dir="ltr">{nameOnly(file) ? displaySize(file.bytes) + ' · ' + modified(file.mtime) : file.path}</code>
            </div>
          </div>
          {doc && <IconButton label="查找" className={search ? 'active' : ''} disabled={busy}
            onClick={search ? closeTool : showSearch}><Search size={17} /></IconButton>}
          <IconButton label="更多查看操作" data-viewer-menu="" disabled={busy} aria-haspopup="menu" aria-expanded={!!menu}
            onClick={e => {
              if (menu) { setMenu(null); focusContent(); return }
              const rect = e.currentTarget.getBoundingClientRect()
              setMenu({ x: rect.right - 222, y: rect.bottom + 4, selected: selection() })
            }}><Ellipsis size={18} /></IconButton>
          <IconButton label={maximized ? '还原' : '最大化'} disabled={busy}
            onMouseDown={e => e.preventDefault()} onClick={toggleSize}>
            {maximized ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </IconButton>
          <IconButton label="关闭" disabled={busy} onClick={close}><X size={18} /></IconButton>
        </header>
        {search && <div className="fv-search" role="search">
          <Search size={15} />
          <input ref={find} aria-label="查找原文" placeholder="查找原文" autoComplete="off" autoCapitalize="off" spellCheck={false}
            value={query} maxLength={160} onChange={e => { setQuery(e.target.value); setHit(0); setJump(n => n + 1) }}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key === 'Enter') { e.preventDefault(); step(1) }
            }} />
          <span role="status">{query && (hits.length ? position + 1 + ' / ' + hits.length : '未找到')}</span>
          <IconButton className="sm" label="上一处" disabled={!hits.length} onClick={() => step(-1)}><ArrowUp size={15} /></IconButton>
          <IconButton className="sm" label="下一处" disabled={!hits.length} onClick={() => step(1)}><ArrowDown size={15} /></IconButton>
          <IconButton className="sm" label="关闭查找" onClick={closeTool}><X size={15} /></IconButton>
        </div>}
        {tool === 'line' && <form className="fv-search fv-goto" aria-label="转到行"
          onSubmit={e => { e.preventDefault(); goToLine() }}>
          <Hash size={15} />
          <label>转到行
            <input ref={lineField} aria-label="行号" inputMode="numeric" autoComplete="off" spellCheck={false}
              aria-invalid={!validLine} aria-describedby={lineHint} placeholder="行号" value={lineInput}
              onChange={e => setLineInput(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) e.preventDefault()
              }} />
          </label>
          <button className="btn sm" type="submit" disabled={!validLine || busy}>转到</button>
          <span id={lineHint} role={validLine ? 'status' : 'alert'}>
            {validLine ? '共 ' + index.count + ' 行' : index.count === 1 ? '请输入 1' : '请输入 1–' + index.count}
          </span>
          <IconButton className="sm" label="取消转到行" onClick={closeTool}><X size={15} /></IconButton>
        </form>}
        {info && <div className={'fv-note' + (notice?.error ? ' is-error' : '')}
          role={notice?.error ? 'alert' : 'status'}>
          {notice?.error ? <CircleAlert size={15} /> : <Info size={15} />}
          <span>{info}</span>
          {notice?.error && <IconButton label="关闭提示" className="sm" onClick={() => setNotice(null)}><X size={14} /></IconButton>}
        </div>}
        <div className={'fv-body' + (raw ? ' is-source' : '')} ref={content} tabIndex={raw ? -1 : 0}>
          {doc ? <>
            <Source field={field} reading={reading} value={draft} index={index} visible={raw} editing={editing} busy={busy} wrap={wrap}
              onChange={text => { if (!moving.current) setDraft(text); if (!notice?.error) setNotice(null) }} onCursor={setCursor} onError={fail} />
            {preview?.view}
          </> : <Media key={file.id + '/' + file.revision} file={file} />}
        </div>
        <footer className="fv-footer">
          <div className="fv-stats" title={sourceLabel + ' · ' + (file.displayHost ?? file.host) + ' · ' + displaySize(file.bytes)}>
            {notice && !notice.error && <span role="status" className="fv-success"><Check size={14} />{notice.text}</span>}
            <span>{canEdit ? file.encoding || 'UTF-8' : '只读'}</span>
            {doc && <span>{doc.mixed ? '混合换行' : doc.eol}</span>}
            {doc && <span>{index.count.toLocaleString('zh-CN')} 行</span>}
            {!editing && !dirty && <span>{displaySize(file.bytes)}</span>}
            {editing && cursor && <span>{cursor}</span>}
          </div>
          {onInsert && !editing && !dirty && <button className={'btn' + (!canEdit ? ' primary' : '')}
            disabled={busy} onClick={insert}>{inserting ? <LoaderCircle size={15} /> : <SquareTerminal size={15} />}
            {inserting ? '核对中…' : '插入终端'}</button>}
          {canEdit && <button className={'btn' + (!editing && !dirty ? ' primary' : '')} disabled={busy} onClick={toggleEditing}>
            {editing ? <Eye size={15} /> : <Pencil size={15} />}{editing ? '预览' : '编辑'}
          </button>}
          {canEdit && (editing || dirty) && <button className="btn primary" disabled={(!dirty && !unavailable) || busy}
            onClick={() => askSave(!!unavailable)}>{busy ? <LoaderCircle size={15} /> : clipboardOnly ? <Copy size={15} /> : <Save size={15} />}
            {busy ? '处理中' : clipboardOnly ? '复制草稿' : unavailable ? '另存到本机' : copyOnly ? '另存为' : '保存'}</button>}
        </footer>
      </div>
      {menu && <ViewerMenu x={menu.x} y={menu.y} actions={actions}
        close={restore => { setMenu(null); if (restore) focusContent() }} />}
    </dialog>, document.body)}
    {prompt === 'details' && <Modal title="文件信息" onClose={dismiss}><Details file={file} /></Modal>}
    {prompt === 'clipboard' && <Modal title="手动复制" onClose={dismiss}>
      <p className="fv-desc">无法访问剪贴板，请手动复制选中的内容。</p>
      <textarea className="input fv-copy" aria-label="待复制内容" readOnly value={copyFallback.current} rows={5}
        data-autofocus onFocus={e => e.currentTarget.select()} />
    </Modal>}
    {prompt && prompt !== 'details' && prompt !== 'clipboard' && (
      <Modal title={prompt === 'close' ? (unavailable ? '保留远程草稿？' : '保存未提交的更改？') : prompt === 'reload' ? '重新载入文件？'
        : prompt === 'saveAs' ? (file.source === 'remote' ? '另存到本机？' : '另存为副本？') : '保存更改？'} width={492} onClose={dismiss}
        footer={<>
          {prompt === 'close' && <button className="btn ghost fv-abandon" onClick={onClose}>放弃更改</button>}
          <button className="btn" data-autofocus={prompt === 'close' || prompt === 'reload' || undefined}
            onClick={dismiss}>{prompt === 'close' ? '继续编辑' : '取消'}</button>
          <button className={'btn ' + (prompt === 'reload' ? 'danger' : 'primary')}
            data-autofocus={prompt === 'save' || prompt === 'saveAs' || undefined}
            onClick={() => clipboardOnly ? copyDraft() : void perform(prompt === 'reload' ? 'reload' : prompt === 'saveAs' || copyOnly ? 'saveAs' : 'save', prompt === 'close')}>
            {prompt === 'close' ? (clipboardOnly ? '复制草稿' : copyOnly ? '另存并关闭' : '保存并关闭') : prompt === 'reload' ? '放弃更改并载入' :
              prompt === 'saveAs' ? '选择保存位置' : '确认保存'}
          </button>
        </>}>
        <div className="fv-confirm">
          <strong>{file.source === 'device' ? file.host : sourceLabel + ' · ' + file.host}</strong>
          <code>{file.path}</code>
          {nameOnly(file) && <small>浏览器未提供完整路径，请核对所选文件。<br />{displaySize(file.bytes)} · 修改于 {modified(file.mtime)}</small>}
          <p>{prompt === 'reload' ? '载入成功后，当前未保存的草稿将被替换。' :
            clipboardOnly ? '此窗口无法直接另存。请复制草稿到本机编辑器，确认已保存后再关闭此窗口。' :
            file.source === 'remote' && (prompt === 'saveAs' || copyOnly) ? (unavailable ? unavailable + '。' : '') +
              '请选择新的本机文本文件。' + (prompt === 'close' ? '副本校验成功后关闭窗口。' : '保存后将继续编辑本机副本。') + '不会写回远程。' :
            prompt === 'saveAs' || copyOnly ? '选择新的文本文件保存副本，保持原文件不变。' :
              file.source === 'device' ? '将更新已选择的本机文件，替换其原有内容。' :
                '将更改远程主机上的文件，替换其原有内容。'}</p>
          {doc && prompt !== 'reload' && <small>{file.encoding || 'UTF-8'} · {doc.mixed ? '保留原换行，新增行使用 ' : ''}{doc.eol}</small>}
        </div>
      </Modal>
    )}
  </>
}
