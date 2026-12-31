import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import type { DesktopOptions } from '../options'
import type { Peer, PTYAPI } from '../types'
import { TerminalOutput } from './output'
import { available, pasteBytes, terminalName, Wire } from './wire'

const encoder = new TextEncoder()
type TerminalOptions = Pick<DesktopOptions, 'terminalFont' | 'cursorBlink' | 'scrollback'>
export type PasteReview = {
  text: string
  state: 'draft' | 'sending' | 'sent' | 'unknown'
}
const noReply = () => true
const colors = {
  background: '#101824', foreground: '#e3eaf5', cursor: '#a6c9ff', cursorAccent: '#14223b',
  selectionBackground: '#385485', selectionInactiveBackground: '#2b4166',
  black: '#1d2735', brightBlack: '#869bb6', red: '#ff8796', brightRed: '#ff9caa',
  green: '#4bdcb2', brightGreen: '#7fedca', blue: '#84b5ff', brightBlue: '#acccff',
  cyan: '#69d2e6', brightCyan: '#8de8fa', yellow: '#f0be6c', brightYellow: '#ffd796',
  magenta: '#bf9aef', brightMagenta: '#dbc0ff', white: '#dbe5f4', brightWhite: '#fff',
}

/** Own xterm independently of React renders. Raw output is decoded by xterm's
 * streaming UTF-8 decoder, including code points that straddle IPC events. */
export class Session {
  readonly serial: number
  readonly wire: Wire
  readonly terminal: Terminal
  private search?: SearchAddon
  private manualSelection?: ReturnType<Terminal['getSelectionPosition']>
  private readonly api: PTYAPI
  private fit: FitAddon
  private notify: () => void
  private element?: HTMLDivElement
  private observer?: ResizeObserver
  private requestedFrame = 0
  private readonly output = new TerminalOutput((bytes, parsed) => this.terminal.write(bytes, parsed))
  private disposed = false
  private visible = false
  private selected = false
  private restoreFocus = false
  composing = false
  away = false
  results = ''
  query = ''
  finding = false
  // Keep IDs only. A failed group close must not keep a removed xterm alive.
  retryRemoval?: string[]
  // In-memory only. Switching workspaces parks an unfinished review on the
  // original PTY. A reconnect never inherits it.
  review?: PasteReview

  constructor(api: PTYAPI, host: Peer, serial: number, notify: () => void, options: TerminalOptions) {
    this.serial = serial
    this.api = api
    this.notify = notify
    this.wire = new Wire(api, host, bytes => this.accept(bytes), () => {
      this.syncInput()
      this.notify()
    })
    this.terminal = new Terminal({
      fontFamily: '"Cascadia Mono", Consolas, "Microsoft YaHei UI", monospace',
      fontSize: options.terminalFont, lineHeight: 1.32, cursorBlink: options.cursorBlink, cursorStyle: 'block',
      // Reducing an existing xterm's scrollback drops older lines immediately.
      // Capture the requested depth once, including for new splits and reconnects.
      scrollback: options.scrollback, scrollOnUserInput: true, convertEol: false, disableStdin: true,
      // addon-search uses xterm 6's marker API for bounded match decorations.
      allowProposedApi: true, altClickMovesCursor: false, rightClickSelectsWord: false,
      logLevel: 'off', theme: colors, linkHandler: { activate: () => {} },
    })
    this.fit = new FitAddon()
    this.terminal.loadAddon(this.fit)
    const t = this.terminal
    // Enter, Tab and Escape can belong to an IME even when their keyCode
    // is not 229. Leave them with the native editor until compositionend;
    // xterm's default keydown path would send the preedit and the key.
    t.attachCustomKeyEventHandler(event => {
      if (event.type === 'keyup') return true
      if (event.isComposing || this.composing) return false
      // Let WebView deliver native clipboard events, including the original
      // payload for multiline paste review. Copying an existing selection
      // must not send an interrupt to the remote process.
      const key = event.key.toLowerCase()
      if (event.shiftKey && key === 'insert') return false
      if ((event.ctrlKey || event.metaKey) && !event.altKey &&
        (key === 'v' || (key === 'c' && t.hasSelection()))) return false
      return true
    })
    // Remote output cannot read the clipboard, create clickable URLs or
    // cause an unsolicited device/status reply to be sent as keyboard input.
    for (const osc of [0, 1, 2, 4, 8, 10, 11, 12, 52]) t.parser.registerOscHandler(osc, noReply)
    for (const id of [
      { final: 'n' }, { prefix: '?', final: 'n' }, { final: 'c' }, { prefix: '>', final: 'c' },
      { final: 't' }, { intermediates: '$', final: 'p' }, { prefix: '?', intermediates: '$', final: 'p' },
    ]) t.parser.registerCsiHandler(id, noReply)
    t.parser.registerDcsHandler({ intermediates: '$', final: 'q' }, noReply)
    t.onData(text => { if (this.acceptingKeys()) void this.wire.write(encoder.encode(text)) })
    t.onBinary(binary => {
      if (!this.acceptingKeys()) return
      const data = Uint8Array.from(binary, c => c.charCodeAt(0))
      void this.wire.write(data)
    })
    t.onResize(size => {
      if (this.manualSelection) this.manualSelection = t.getSelectionPosition()
      this.wire.resize(size)
      this.notify()
    })
    t.onWriteParsed(() => {
      // Scrollback trimming may move a selection even without a mouse event.
      if (this.manualSelection) this.manualSelection = t.getSelectionPosition()
    })
    t.onSelectionChange(() => {
      // The addon clears and reselects synchronously before reporting an
      // updated count. Inspect only the final selection at the end of this
      // turn. Never retain the text of a user selection or copy a long log.
      if (this.search) queueMicrotask(() => {
        if (!this.search) return
        const selection = t.getSelectionPosition()
        this.manualSelection = selection && (selection.end.y !== selection.start.y ||
          selection.end.x - selection.start.x > this.query.length * 2 ||
          t.getSelection().toLowerCase() !== this.query.toLowerCase()) ? selection : undefined
      })
    })
    t.onScroll(() => {
      const buf = t.buffer.active
      const away = buf.viewportY < buf.baseY
      if (this.away !== away) { this.away = away; this.notify() }
    })
  }

  private searchAddon() {
    if (this.search) return this.search
    const search = this.search = new SearchAddon({ highlightLimit: 160 })
    this.terminal.loadAddon(search)
    search.onDidChangeResults(info => {
      if (this.manualSelection) this.restoreSelection(this.manualSelection)
      const count = info.resultIndex < 0 && info.resultCount >= 160 ? '160+' :
        info.resultCount ? info.resultIndex + 1 + ' / ' + info.resultCount : '未找到'
      if (count !== this.results) { this.results = count; this.notify() }
    })
    return search
  }

  private releaseSearch() {
    this.manualSelection = undefined
    this.search?.dispose()
    this.search = undefined
  }

  // The search addon re-scans scrollback and recreates decorations after
  // every output pause. Suspend just that work, not PTY parsing or history.
  private syncSearch() {
    if (!this.visible || this.hidden) {
      this.releaseSearch()
      return
    }
    if (this.disposed || !this.finding || !this.query || this.search) return
    const t = this.terminal
    const before = t.getSelectionPosition()
    const viewport = t.buffer.active.viewportY
    this.find(this.query, true, true)
    this.restoreSelection(before)
    if (viewport !== t.buffer.active.viewportY) t.scrollToLine(viewport)
  }

  private restoreSelection(before: ReturnType<Terminal['getSelectionPosition']>) {
    // Rebuilding matches may select a result outside the reading position.
    // Preserve the actual selection, which may be a manual one, too.
    const t = this.terminal
    const after = t.getSelectionPosition()
    if (!before) t.clearSelection()
    else if (before.start.x !== after?.start.x || before.start.y !== after.start.y ||
      before.end.x !== after.end.x || before.end.y !== after.end.y) {
      const length = (before.end.y - before.start.y) * t.cols + before.end.x - before.start.x
      t.select(before.start.x, before.start.y, length)
    }
  }

  get id() { return this.wire.id }
  get host() { return this.wire.host }
  get label() { return terminalName(this.host) + ' · ' + this.serial }
  get live() { return this.wire.phase === 'live' }
  get hidden() { return document.hidden || !!this.api.getWindowState?.().hidden }
  get ready() { return this.live && !this.disposed && this.terminal.element?.isConnected }
  get terminalLabel() { return this.label + (this.host.user ? ' · ' + this.host.user : '') }
  get pendingOutput() { return this.output.pendingBytes !== 0 }

  private acceptingKeys() {
    return this.live && this.visible && this.selected && !this.hidden && this.terminal.textarea === document.activeElement &&
      !document.querySelector('dialog[open]')
  }
  private syncInput() {
    if (this.disposed) return
    const hidden = this.hidden
    this.terminal.options.disableStdin = !this.live || !this.visible || !this.selected || hidden
    this.output.setBackground((hidden || !this.visible) && this.wire.phase !== 'closed')
    if (!this.visible || !this.selected) this.restoreFocus = false
    if (this.element && this.element.hidden !== hidden) {
      // A native tray hide need not hide the WebView document. Let xterm's
      // intersection observer suspend rendering while it continues parsing
      // into the same bounded buffer. Never queue output for a later replay.
      if (hidden) this.restoreFocus = this.terminal.textarea === document.activeElement
      this.element.hidden = hidden
      if (!hidden) {
        if (this.restoreFocus && document.activeElement === document.body) this.focus()
        this.restoreFocus = false
      }
    }
    if (this.wire.phase === 'closed' && this.terminal.textarea) {
      this.terminal.textarea.value = ''
      this.composing = false
    }
  }
  private accept(bytes: Uint8Array) {
    if (this.disposed || !bytes.length) return
    if (!this.output.accept(bytes)) {
      this.wire.stopReceiving('输出超过缓冲上限，已停止接收，末尾内容可能不完整。')
    }
  }
  attach(element: HTMLDivElement) {
    if (this.disposed || this.element) return
    this.element = element
    this.terminal.open(element)
    const area = this.terminal.textarea
    if (area) {
      area.setAttribute('aria-label', '终端输入 · ' + this.label)
      area.autocomplete = 'off'
      area.spellcheck = false
    }
    this.observer = new ResizeObserver(() => this.requestFit())
    this.observer.observe(element)
  }
  layout(visible: boolean, selected: boolean, size: number, cursorBlink: boolean) {
    if (this.disposed) return
    this.visible = visible
    this.selected = selected
    this.syncSearch()
    this.syncInput()
    if (!visible || !selected) this.terminal.blur()
    if (this.terminal.options.fontSize !== size) this.terminal.options.fontSize = size
    if (this.terminal.options.cursorBlink !== cursorBlink) this.terminal.options.cursorBlink = cursorBlink
    if (visible) this.requestFit()
  }
  windowChanged() {
    if (this.disposed || !this.visible) return
    this.syncInput()
    this.syncSearch()
    if (!this.hidden) this.requestFit()
  }
  private requestFit() {
    if (this.disposed || !this.visible || this.hidden || this.requestedFrame) return
    this.requestedFrame = requestAnimationFrame(() => {
      this.requestedFrame = 0
      this.fitVisible()
    })
  }
  fitVisible() {
    if (this.disposed || !this.visible || this.hidden || !this.element?.clientWidth || !this.element.clientHeight) return
    const size = this.fit.proposeDimensions()
    if (!size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows)) return
    const cols = Math.max(2, Math.min(size.cols, 512))
    const rows = Math.max(1, Math.min(size.rows, 256))
    if (cols !== this.terminal.cols || rows !== this.terminal.rows) this.resize(cols, rows)
    if (this.wire.phase === 'initial') void this.wire.open({ cols, rows })
  }
  private resize(cols: number, rows: number) {
    const terminal = this.terminal
    const buffer = terminal.buffer.active
    if (buffer.type !== 'normal' || buffer.viewportY === buffer.baseY) {
      terminal.resize(cols, rows)
      return
    }
    // Xterm adjusts the viewport from the bottom on resize. Pin the first
    // visible logical line instead, even if preceding lines wrap differently.
    let first = buffer.viewportY
    while (first > 0 && buffer.getLine(first)?.isWrapped) first--
    const offset = (buffer.viewportY - first) * terminal.cols
    const anchor = terminal.registerMarker(first - buffer.baseY - buffer.cursorY)
    try {
      terminal.resize(cols, rows)
      if (anchor.isDisposed) return
      let line = anchor.line
      for (let col = cols; col <= offset && buffer.getLine(line + 1)?.isWrapped; col += cols) line++
      terminal.scrollToLine(line)
      // Xterm 6 scrolls by a row delta from the old pixel offset. A change
      // of cell height can leave a residual offset until the first scroll.
      if (buffer.viewportY !== line) terminal.scrollToLine(line)
    } finally {
      anchor.dispose()
    }
  }
  focus() {
    if (this.visible && this.selected && !this.hidden && !this.disposed && !document.querySelector('dialog[open]')) {
      this.terminal.focus()
    }
  }
  find(text: string, forward = true, incremental = false) {
    this.query = text
    this.manualSelection = undefined
    if (!text) {
      this.results = ''
      this.releaseSearch()
      this.terminal.clearSelection()
    } else {
      const search = this.searchAddon()
      const options = { incremental, regex: false, decorations: {
        matchBackground: '#624e26', matchOverviewRuler: '#806a41',
        activeMatchBackground: '#c38a24', activeMatchColorOverviewRuler: '#ffd050',
      } }
      const hit = forward ? search.findNext(text, options) : search.findPrevious(text, options)
      if (!hit) this.results = '未找到'
    }
    this.notify()
  }
  hideSearch() {
    this.finding = false
    this.releaseSearch()
    this.terminal.clearSelection()
    this.notify()
    this.focus()
  }
  insertionIssue() {
    if (this.hidden) return '窗口已隐藏，请返回终端后再确认。'
    if (!this.ready) return '目标会话尚未就绪或已断开。'
    if (this.composing) return '正在输入法组词，请完成输入后再试。'
    if (this.wire.busy || this.pendingOutput) return '会话仍在处理输入或输出，请稍后再试。'
    if (this.terminal.buffer.active.type !== 'normal' || this.terminal.modes.mouseTrackingMode !== 'none') {
      return '目标正在交互程序中，请先返回 Bash 命令行。'
    }
    return ''
  }
  paste(text: string) {
    if (!this.visible || !this.selected || this.hidden || !this.ready || this.composing) {
      throw new Error('会话不可输入，请重新确认目标。')
    }
    const bytes = pasteBytes(text, this.terminal.modes.bracketedPasteMode)
    this.terminal.scrollToBottom()
    return this.wire.write(bytes)
  }
  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.review = undefined
    this.notify = () => {}
    cancelAnimationFrame(this.requestedFrame)
    this.observer?.disconnect()
    this.releaseSearch()
    this.output.dispose()
    this.wire.dispose()
    this.terminal.dispose()
    this.element = undefined
  }
}

export type TerminalTab = {
  id: string
  name?: string
  panes: Session[]
  selected: Session
  direction: 'columns' | 'rows'
  ratio: number
}
export const tabName = (tab: TerminalTab) => tab.name || terminalName(tab.selected.host)
export const maxSessions = 12
// Each retained xterm owns its screen and configured scrollback (at most
// 10,000 lines). Leave room for a full new set after twelve shells exit.
export const maxTerminalViews = 24

export function terminalLimit(occupied: number, views: number) {
  if (occupied >= maxSessions) return maxSessions + ' 个运行名额已满'
  if (views >= maxTerminalViews) return '终端及回看已达 ' + maxTerminalViews + ' 个'
  return ''
}

export class Desk {
  tabs: TerminalTab[] = []
  current: TerminalTab | null = null
  private next = 1
  private revision = 0
  private listeners = new Set<() => void>()
  private removals = new Set<Session[]>()
  snapshot = () => this.revision
  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }
  changed = () => {
    for (const targets of this.removals) {
      if (targets.some(s => s.wire.phase === 'unconfirmed')) {
        // A refusal or timeout cancels the whole history deletion. A late
        // exit may correct the status, never discard a log being read.
        this.removals.delete(targets)
      } else if (targets.every(s => s.wire.phase === 'closed')) {
        this.removals.delete(targets)
        for (const session of targets) this.forget(session)
      }
    }
    this.revision++
    this.listeners.forEach(fn => fn())
  }
  get sessions() { return this.tabs.flatMap(t => t.panes) }
  get selected() { return this.current?.selected }
  tabOf(session: Session) { return this.tabs.find(t => t.panes.includes(session)) }
  select(session: Session) {
    const tab = this.tabOf(session)
    if (!tab || this.selected === session) return
    this.current = tab
    tab.selected = session
    this.changed()
  }
  create(api: PTYAPI, host: Peer, options: TerminalOptions, split?: TerminalTab['direction'], limit = maxSessions, viewLimit = maxTerminalViews) {
    if (!host.connected) throw new Error('主机已断开，请先重新连接。')
    const sessions = this.sessions
    if (sessions.filter(s => s.wire.phase !== 'closed').length >= Math.min(limit, maxSessions)) {
      throw new Error('运行名额已满，请先结束空闲会话。')
    }
    if (sessions.length >= Math.min(viewLimit, maxTerminalViews)) throw new Error('回看空间已满，请先清理已结束会话。')
    const current = this.current
    if (split && current && (current.panes.length > 1 || !available(current.selected.host, [host]))) {
      throw new Error('分屏目标已经变化。')
    }
    const session = new Session(api, host, this.next++, this.changed, options)
    if (split && current) {
      current.panes.push(session)
      current.selected = session
      current.direction = split
      current.ratio = .5
    } else {
      this.current = { id: session.id, selected: session, panes: [session], direction: 'columns', ratio: .5 }
      this.tabs.push(this.current)
    }
    this.changed()
    return session
  }
  move(tab: TerminalTab, to: number) {
    const from = this.tabs.indexOf(tab)
    if (from < 0 || from === to || to < 0 || to >= this.tabs.length) return
    this.tabs.splice(to, 0, ...this.tabs.splice(from, 1))
    this.changed()
  }
  removing(session: Session) {
    return [...this.removals].some(targets => targets.includes(session))
  }
  retryBlocked(session: Session) {
    const ids = session.retryRemoval
    return !!ids && this.tabOf(session)?.panes.some(s => ids.includes(s.id) && s.wire.phase === 'closing')
  }
  remove(session: Session, all: boolean) {
    const tab = this.tabOf(session)
    if (!tab) return
    const targets = all ? [...tab.panes] : [session]
    if (targets.some(s => s.wire.phase === 'closing' || this.removing(s))) return
    for (const s of targets) {
      s.retryRemoval = targets.map(t => t.id)
      s.wire.confirmClose()
    }
    this.removals.add(targets)
    this.changed()
  }
  private forget(session: Session) {
    const tab = this.tabOf(session)
    if (!tab || session.wire.phase !== 'closed') return
    if (tab.panes.length === 1) {
      const index = this.tabs.indexOf(tab)
      this.tabs.splice(index, 1)
      if (this.current === tab) this.current = this.tabs[index] ?? this.tabs[index - 1] ?? null
    } else {
      tab.panes = tab.panes.filter(s => s !== session)
      tab.selected = tab.panes[0]
    }
    session.dispose()
  }
  synchronize(hosts: Peer[]) {
    for (const session of this.sessions) {
      const actual = hosts.find(h => available(session.host, [h]))
      if (!actual) session.wire.close('原主机已断开或连接身份发生变化。')
      else if (session.host.name !== actual.name || session.host.showNumber !== actual.showNumber ||
        session.host.railIndex !== actual.railIndex || session.host.previousAlias !== actual.previousAlias) {
        session.host.name = actual.name
        session.host.showNumber = actual.showNumber
        session.host.railIndex = actual.railIndex
        session.host.previousAlias = actual.previousAlias
        session.terminal.textarea?.setAttribute('aria-label', '终端输入 · ' + session.label)
        this.changed()
      }
    }
  }
  dispose() {
    this.removals.clear()
    this.sessions.forEach(session => session.dispose())
    this.current = null
    this.tabs = []
    this.listeners.clear()
  }
}
