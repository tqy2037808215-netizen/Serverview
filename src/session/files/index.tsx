import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowDownToLine, ArrowUpFromLine, Copy, Eye, FilePenLine, FolderInput, FolderOpen, FolderPlus,
  HardDrive, House, ListFilter, LoaderCircle, MoreHorizontal, PencilLine, RefreshCw,
  Server, SquareTerminal, TextCursorInput, Trash2,
} from 'lucide-react'
import { Modal } from '../../ui'
import { deviceActions } from '../../device'
import { canSaveAs, safeMessage, saveRemoteCopy, type DeviceSession } from '../../device/files'
import { FileViewer } from '../../viewer'
import { ViewerMenu, type ViewerAction } from '../../viewer/Menu'
import type { ViewerFile } from '../../viewer/types'
import type { FileItem, RealFilesProps, Side } from '../types'
import { checkedDirectory, useDirectory, type Browser } from './browser'
import { ConfirmationDialog, TransferPanel, type Confirmation } from './Dialogs'
import { BrowserPane, type Command, type PaneRef, type PendingDrag } from './Pane'
import {
  absolute, asDocument, checkSegment, childPath, containsPath, endpoint, errorText, exactItem, fileKey,
  homeProtection, mayEdit, parentPath, parseInput, protectsHome, requireItem, requireReady, saveDocument, type Endpoint,
} from './paths'
import { available, planTransfers, remoteSide, reviewRetries, retryTarget, TransferQueue, type Job } from './transfers'
import '../../files/files.css'
import './files.css'

type Popup = Confirmation | { kind: 'copy'; paths: string }
  | { kind: 'file'; target: Endpoint; path: string; file: ViewerFile; editing: boolean; copy?: DeviceSession }
type Menu = { side: Side; key: string; dir: string; entries: FileItem[]; x: number; y: number; more: boolean }
type Preparation = { message: string; picker?: boolean; retry?: { job: Job; target: Endpoint } }

function commands(pane: Browser, other: Browser, items: FileItem[], blocked: boolean, locked: boolean) {
  const one = items.length === 1
  const local = pane.target.side === 'local'
  const usable = pane.usable && !blocked
  const valid = items.length > 0 && items.every(e => e.kind !== 'link' && !!e.revision)
  const protectedSelection = !local && items.some(e => protectsHome(pane.target, childPath(pane.view.path, e.name)))
  const mutable = valid && usable && !protectedSelection
  const transfer = valid && items.every(e => e.kind === 'file') && other.usable
  const directory = one && items[0].kind === 'dir'
  const entries = {
    device: ['打开本机文件', FolderOpen, !blocked],
    pick: ['选择本机目录', HardDrive, !locked && !blocked],
    connect: ['连接服务器', Server, !blocked],
    open: [directory ? '打开目录' : '预览', directory ? FolderOpen : Eye, usable && one && valid],
    edit: ['编辑', FilePenLine, usable && one && mayEdit(pane.target, items[0])],
    transfer: [local ? '上传' : '下载', local ? ArrowUpFromLine : ArrowDownToLine, usable && transfer],
    insert: ['插入终端', SquareTerminal, usable && valid && one && !local],
    copy: ['复制路径', Copy, usable && items.length > 0],
    new: ['新建目录', FolderPlus, usable],
    rename: ['重命名', PencilLine, mutable && one],
    move: ['移动', FolderInput, mutable],
    delete: ['删除', Trash2, mutable],
    home: ['远程主目录', House, !local && pane.target.ready && !pane.view.busy && !blocked],
    refresh: ['刷新目录', RefreshCw, pane.target.ready && !blocked && !pane.view.busy],
    filter: ['筛选', ListFilter, pane.target.ready && !blocked],
    path: ['编辑路径', TextCursorInput, pane.target.ready && !blocked],
  } as const
  return (command: Command) => {
    const [label, Icon, enabled] = entries[command]
    let title: string = label
    if (!enabled) {
      if (command === 'transfer') title = other.target.fileError ? '文件服务不可用，请重试' : !other.target.ready
        ? (local ? '请先连接远程主机' : '请先选择本机目录') : '请选择常规文件，目录需先打开'
      if (command === 'edit') title = '请选择不超过 2 MiB 的文本文件'
      if (command === 'insert') title = '请选择一个远程文件或目录'
      if (command === 'pick' && locked) title = '传输中无法更换本机目录'
      if (protectedSelection && ['move', 'rename', 'delete'].includes(command)) title = homeProtection
    }
    return { label, Icon, disabled: !enabled, title }
  }
}

// A closed pane keeps its directory history and grant. Hide its selection
// and transfer destination from the toolbar and menus.
function presented(browser: Browser, closed: boolean): Browser {
  if (!closed) return browser
  return { ...browser, target: { ...browser.target, ready: false }, usable: false, selected: [] }
}

export function RealFiles(props: RealFilesProps) {
  const { api, host, hosts, localRoot, active, toast, onConnect, onOpenDevice, onEditorDirtyChange, onInsertPath } = props
  const [closed, setClosed] = useState(() => new Set<string>())
  const remoteTarget = endpoint('remote', host, localRoot)
  const localTarget = endpoint('local', host, localRoot)
  const hidden = {
    remote: remoteTarget.ready && closed.has(remoteTarget.host),
    local: localTarget.ready && closed.has('local'),
  }
  const remote = presented(useDirectory(api, remoteTarget, active && !hidden.remote), hidden.remote)
  const local = presented(useDirectory(api, localTarget, active && !hidden.local), hidden.local)
  const panes = { remote, local }
  const layout = remote.target.ready && local.target.ready ? 'split'
    : remote.target.ready || local.target.ready ? 'single' : 'start'
  const [preferred, prefer] = useState<Side>(host ? 'remote' : 'local')
  // A missing endpoint may fall back to the other pane on opening. Once a
  // user chooses a pane, losing its connection must not redirect actions
  // to a selection left behind on the other machine.
  const [explicitSide, pinSide] = useState(false)
  function setSide(which: Side, explicit = false) {
    prefer(which)
    pinSide(explicit)
  }
  const side = panes[preferred].target.ready || layout === 'start' || explicitSide
    ? preferred : remote.target.ready ? 'remote' : 'local'
  const [popup, setPopup] = useState<Popup | null>(null)
  const [menu, setMenu] = useState<Menu | null>(null)
  const [drag, setDrag] = useState<PendingDrag | null>(null)
  const [expanded, expand] = useState(false)
  const [pending, setPending] = useState<Preparation | null>(null)
  const [queue] = useState(() => new TransferQueue())
  const [rootLocked, setRootLocked] = useState(false)
  const localRef = useRef<PaneRef>(null)
  const remoteRef = useRef<PaneRef>(null)
  const restoreList = useRef<string | null>(null)
  const paneFocus = useRef<Side | null>(null)
  const handledOpen = useRef<RealFilesProps['openRequest']>(undefined)
  const live = useRef({ panes, props })
  const serial = useRef(0)
  const rootRequest = useRef(0)
  const copying = useRef(0)
  const blocked = !!pending
  const current = panes[side]
  const peer = (pane: Browser) => pane.target.side === 'remote' ? local : remote
  const handle = (pane: Browser) => (pane.target.side === 'local' ? localRef : remoteRef).current
  const allow = (job: Job) => !!retryTarget(job, hosts, localRoot)

  function showPane(which: Side, show: boolean) {
    if (!active || blocked || popup) return
    const key = which === 'local' ? 'local' : remoteTarget.host
    const other = which === 'local' ? 'remote' : 'local'
    const next = show || !panes[other].target.ready ? which : other
    if (show && hidden[which]) {
      const pane = panes[which]
      pane.invalidate(pane.target.key, pane.view.path)
    }
    setClosed(previous => {
      const updated = new Set([...previous].filter(id => id === 'local' || hosts.some(h => h.id === id)))
      if (show) updated.delete(key)
      else updated.add(key)
      return updated
    })
    setMenu(null)
    setDrag(null)
    restoreList.current = null
    paneFocus.current = next
    setSide(next, show)
  }
  useLayoutEffect(() => {
    const next = paneFocus.current
    if (next && active && !document.querySelector('dialog[open]')) handle(panes[next])?.focusPane()
    paneFocus.current = null
  })

  useLayoutEffect(() => {
    live.current = { panes, props }
    queue.runtime = {
      api, available: plan => available(plan, hosts, localRoot),
      change() { setRootLocked(queue.count > 0); props.onTransferCount(queue.count) },
      committed(job) { panes[job.to.side].invalidate(job.to.key, parentPath(job.dest)) },
      // The queue has its own live failure count and per-job reason. A second
      // notice on the Files page would cover the retry controls in short panes.
      warn(text, recorded) { if (!recorded || !active) toast(text, 'error') },
    }
  })
  // A file can finish verification after a minimize/restore, or after
  // leaving the source page. Revoke only the pending insert intent. File
  // transfers and editor drafts have their own independent lifetimes.
  const insertEpoch = useRef(0)
  useLayoutEffect(() => {
    const invalidate = () => { insertEpoch.current++ }
    if (!active) return
    const unsubscribe = api.onWindowState?.(invalidate)
    document.addEventListener('visibilitychange', invalidate)
    return () => {
      invalidate()
      unsubscribe?.()
      document.removeEventListener('visibilitychange', invalidate)
    }
  }, [api, active, remote.target.key])
  function checkInsert(epoch: number) {
    if (epoch !== insertEpoch.current || document.hidden) throw new Error('窗口已变化，请重新选择要插入的路径。')
  }
  useLayoutEffect(() => api.progress(event => queue.progress(event)), [api, queue])
  useLayoutEffect(() => () => { queue.runtime = undefined; serial.current++; rootRequest.current++ }, [queue])
  function resetRequests() {
    cancelPending()
    setMenu(null)
    setDrag(null)
  }
  useLayoutEffect(resetRequests, [active, remote.target.key, remote.target.ready])
  // A retry may belong to a background host. Revoke on the first break
  // in identity, even if the same selection reappears before I/O returns.
  useLayoutEffect(() => {
    const retry = pending?.retry
    if (retry && retryTarget(retry.job, hosts, localRoot)?.key !== retry.target.key) {
      cancelPending()
      toast('原连接或授权目录已变化，已停止核对。请重新选择要重试的文件。', 'error')
    }
    if (popup?.kind !== 'transfer' || popup.expired || !popup.plans.length) return
    const plan = popup.plans[0]
    const original = popup.retry?.[0]
    if (!available(plan, hosts, localRoot) || original && retryTarget(original, hosts, localRoot)?.key !== remoteSide(plan).key) {
      setPopup({ ...popup, expired: true })
    }
  }, [pending, popup, hosts, localRoot])
  useLayoutEffect(() => {
    rootRequest.current++
    // The bridge can publish the new local root before pickLocal resolves.
    // That is the picker's own result, not a change of request identity.
    if (!pending?.picker) resetRequests()
  }, [local.target.key])
  useLayoutEffect(() => { setSide(host ? 'remote' : 'local') }, [host?.id])
  useLayoutEffect(() => {
    const request = props.openRequest
    if (!request || request === handledOpen.current) return
    handledOpen.current = request
    if (!active || request.hostId !== (host?.id ?? 'local') || (host && !host.connected)) return
    // Opening a hidden pane is explicit. A pending SFTP connection must
    // never redirect this action to the other side's current selection.
    showPane(host ? 'remote' : 'local', true)
  }, [props.openRequest, active, host?.id, host?.connected])
  const menuPane = menu && panes[menu.side]
  useLayoutEffect(() => {
    if (!active || !menu || !menuPane || menuPane.view.busy) return
    if (menuPane.matches(menu.key, menu.dir, menu.entries)) return
    setMenu(null)
    if (current.target.key !== menu.key || document.querySelector('dialog[open]')) return
    if (document.activeElement === document.body || document.activeElement?.closest('.fv-menu')) handle(menuPane)?.focus()
  }, [active, menu, menuPane?.view.path, menuPane?.view.busy, menuPane?.view.entries, menuPane?.target.key])
  // Restore during the close commit, before another pane can receive input.
  // A deferred animation frame could steal focus from that next interaction.
  useLayoutEffect(() => {
    if (!restoreList.current || popup || pending) return
    const key = restoreList.current
    restoreList.current = null
    if (active && current.target.key === key && !document.querySelector('dialog[open]')) handle(current)?.focus()
  })
  const selection = useMemo(() => JSON.stringify(current.selected.map(e => [e.name, e.revision])),[current.selected])
  useLayoutEffect(() => {
    copying.current++
  }, [active, side, current.target.key, current.target.ready, current.view.path, current.view.query, selection])

  function verify(target: Endpoint) {
    const current = live.current.panes[target.side].target
    if (!live.current.props.active || current.key !== target.key) throw new Error('主机连接或授权目录已变化，请重新选择')
    requireReady(current)
    return current
  }
  function cancelPending() { serial.current++; setPending(null) }
  async function prepare(message: string, action: (guard: () => void) => Promise<Popup | null>, options?: Omit<Preparation, 'message'>) {
    if (blocked) return
    const token = ++serial.current
    const guard = () => { if (serial.current !== token) throw new Error('操作已取消') }
    setPending({ message, ...options })
    try {
      const result = await action(guard)
      if (token === serial.current && result) setPopup(result)
    } catch (error) {
      if (token === serial.current) toast(errorText(error), 'error')
    } finally {
      if (token === serial.current) setPending(null)
    }
  }
  function transfer(from: Browser, entries: FileItem[], destination?: string) {
    const to = peer(from)
    if (!from.usable || !to.usable) return
    const dir = from.view.path
    const dest = destination || to.view.path
    void prepare('正在核对源文件与目标目录', async guard => {
      queue.checkCapacity(entries.length)
      const plans = await planTransfers(api, from.target, dir, entries, to.target, dest, guard)
      return { kind: 'transfer', plans }
    })
  }
  function verifyRetry(job: Job, target: Endpoint) {
    const latest = live.current.props
    if (!queue.jobs.includes(job) || retryTarget(job, latest.hosts, latest.localRoot)?.key !== target.key) {
      throw new Error('原连接、本机目录或可用连接已变化，请重新核对后重试')
    }
  }
  function retry(job: Job, entireBatch = false) {
    const target = retryTarget(job, hosts, localRoot)
    if (!target) { toast('请连接原主机并选择原本机目录', 'error'); return }
    const originals = entireBatch ? queue.failures(job) : [job]
    void prepare(entireBatch ? '正在核对同批 ' + originals.length + ' 项的来源与目标' : '正在核对原主机与文件版本', async guard => {
      // Checking membership scans the ledger. Do it per identity update
      // and once at completion, never per file in a 20,000-item batch.
      let checked: RealFilesProps | undefined
      const check = () => {
        guard()
        if (checked !== live.current.props) {
          verifyRetry(job, target)
          checked = live.current.props
        }
      }
      const { plans, approved, skipped } = await reviewRetries(api, originals, target, check)
      guard()
      verifyRetry(job, target)
      if (!entireBatch && skipped.length) throw new Error(skipped[0].reason)
      return { kind: 'transfer', plans, retry: approved, skipped }
    }, { retry: { job, target } })
  }
  function drop(to: Browser, dest: string) {
    setDrag(null)
    if (!drag || drag.side === to.target.side) return
    const from = panes[drag.side]
    if (!from.matches(drag.key, drag.dir, drag.entries) || !to.usable) {
      toast('源文件或目标目录已变化，请重新选择', 'error')
      return
    }
    transfer(from, drag.entries, dest)
  }
  function run(pane: Browser, action: Command, entries = pane.selected) {
    if (!active) return
    const { target, view } = pane
    if (action === 'refresh' && target.fileError && props.onRetryFiles) {
      if (!blocked && !props.retryingFiles) props.onRetryFiles()
      return
    }
    const { disabled, title } = commands(pane, peer(pane), entries, blocked, rootLocked)(action)
    if (disabled) { toast(title); return }
    try {
      if (action === 'device') { onOpenDevice(); return }
      if (action === 'connect') { onConnect(); return }
      if (action === 'pick') {
        if (queue.count) throw new Error('传输结束后才能更换本机目录')
        const ticket = ++rootRequest.current
        void prepare('请选择本机目录', async guard => {
          const root = await api.pickLocal()
          // A grant can already be effective when the user leaves the page.
          // Invalidate only that root, independently of restoring UI focus.
          const browser = live.current.panes.local
          if (root && ticket === rootRequest.current && root === localRoot && browser.target.root === root) browser.reselect()
          guard()
          if (root) {
            setClosed(previous => {
              if (!previous.has('local')) return previous
              const next = new Set(previous)
              next.delete('local')
              return next
            })
            restoreList.current = endpoint('local', null, root).key
            setSide('local')
          }
          return null
        }, { picker: true })
        return
      }
      if (action === 'filter') { handle(pane)?.filter(); return }
      if (action === 'path') { handle(pane)?.path(); return }
      if (action === 'home') { pane.navigate('home'); handle(pane)?.focus(); return }
      if (action === 'refresh') { pane.navigate('refresh'); return }
      if (!pane.matches(target.key, view.path, entries)) throw new Error('所选项目已变化，请刷新目录')
      if (action === 'copy') {
        for (const entry of entries) checkSegment(target, entry.name)
        const paths = entries.map(e => absolute(target, childPath(view.path, e.name))).join('\n')
        const token = ++copying.current
        if (!navigator.clipboard?.writeText) { setPopup({ kind: 'copy', paths }); return }
        navigator.clipboard.writeText(paths).then(() => {
          if (token === copying.current) toast('已复制路径', 'success')
        }).catch(() => {
          if (token === copying.current && !document.querySelector('dialog[open]')) setPopup({ kind: 'copy', paths })
        })
        return
      }
      if (action === 'new') {
        setPopup({ kind: action, target, dir: view.path, entries: [] })
        return
      }
      if (action === 'move' || action === 'delete' || action === 'rename') {
        void prepare('正在核对所选项目', async guard => {
          const confirmed: FileItem[] = []
          for (const entry of entries) {
            guard()
            verify(target)
            confirmed.push(await exactItem(api, target, childPath(view.path, entry.name), entry))
          }
          return { kind: action, target, dir: view.path, entries: confirmed }
        })
        return
      }
      for (const entry of entries) requireItem(target, entry)
      if (action === 'transfer') { transfer(pane, entries); return }
      const entry = entries[0]
      const path = childPath(view.path, entry.name)
      if (entries !== pane.selected) pane.select([entry.name])
      if (action === 'insert') {
        void prepare('正在核对远程路径', async guard => {
          const epoch = insertEpoch.current
          const directory = await api.list(target.host, target.side, view.path)
          guard()
          checkInsert(epoch)
          verify(target)
          const fresh = checkedDirectory(target, view.path, directory).find(e => e.name === entry.name)
          if (!fresh || fresh.kind !== entry.kind || fresh.revision !== entry.revision) {
            throw new Error('项目已变化，请刷新后重新选择')
          }
          onInsertPath(target.host, absolute(target, path))
          return null
        })
        return
      }
      if (entry.kind === 'dir') { void pane.load(path); return }
      void prepare('正在读取 ' + entry.name, async guard => {
        const data = await api.read(target.host, target.side, path, entry.revision)
        guard()
        const file = await asDocument(verify(target), path, data, entry.revision)
        return { kind: 'file', file, path, target, editing: action === 'edit' }
      })
    } catch (error) { toast(errorText(error), 'error') }
  }

  function close() {
    restoreList.current = current.target.key
    setPopup(null)
  }
  async function submit(action: Confirmation, input: string) {
    if (action.kind === 'transfer') {
      if (action.expired) throw new Error('传输确认已失效，请重新核对原连接和目录')
      if (!action.plans.length) throw new Error('没有可重试的文件，请重新选择')
      // A group always shares an immutable connection, grant and directory.
      // The queue additionally checks that every confirmed record is intact.
      if (action.retry) verifyRetry(action.retry[0], remoteSide(action.plans[0]))
      queue.enqueue(action.plans, action.retry?.map(j => j.id))
      expand(true)
      close()
      return
    }
    const { target, dir, entries, kind } = action
    verify(target)
    const pane = live.current.panes[target.side]
    if (!pane.matches(target.key, dir, entries)) throw new Error('目录内容已变化，请重新核对选区')
    for (const entry of entries) {
      requireItem(target, entry)
      if (protectsHome(target, childPath(dir, entry.name))) throw new Error(homeProtection)
    }
    if (kind === 'new' || kind === 'rename') checkSegment(target, input, true)
    if (kind === 'rename' && input === entries[0].name) throw new Error('请输入不同的新名称')
    const dest = kind === 'move' ? parseInput(target, dir, input) : dir
    if (kind === 'move' && fileKey(target, dest) === fileKey(target, dir)) throw new Error('请选择其他目录')
    if (kind === 'move' && entries.some(e => {
      const source = childPath(dir, e.name)
      return e.kind === 'dir' && containsPath(target, source, dest)
    })) throw new Error('不能移动到自身或其子目录')
    if (kind === 'rename' && protectsHome(target, childPath(dir, input)) ||
        kind === 'move' && entries.some(e => protectsHome(target, childPath(dest, e.name)))) {
      throw new Error(homeProtection)
    }
    let completed = 0
    onEditorDirtyChange(true)
    try {
      if (kind === 'new') {
        await api.createDirectory(target.host, target.side, childPath(dir, input))
        completed++
      } else {
        for (const entry of entries) {
          verify(target)
          const path = childPath(dir, entry.name)
          if (kind === 'delete') await api.remove(target.host, target.side, path, entry.revision)
          else await api.move(target.host, target.side, path, childPath(dest, kind === 'rename' ? input : entry.name), entry.revision)
          completed++
        }
      }
      close()
      toast(kind === 'new' ? '目录已创建' : kind === 'rename' ? '已重命名' :
        (kind === 'delete' ? '已删除 ' : '已移动 ') + completed + ' 项', 'success')
    } catch (error) {
      if (completed) throw new Error('已处理 ' + completed + ' 项，其余操作已停止。' + errorText(error))
      throw error
    } finally {
      onEditorDirtyChange(false)
      live.current.panes[target.side].invalidate(target.key, dir, completed && (kind === 'new' || kind === 'rename') ? input : undefined)
    }
  }
  function viewer(dialog: Extract<Popup, { kind: 'file' }>) {
    const { file, target, path, editing } = dialog
    const applyCopy = async (action: () => Promise<DeviceSession>) => {
      try {
        const copy = await action()
        // Switch every subsequent action, including reload, to this exact
        // local handle. A reconnect cannot redirect the local editor.
        setPopup({ ...dialog, file: copy.file, copy })
        return copy.file
      } catch (error) { throw new Error(safeMessage(error)) }
    }
    if (dialog.copy) return <FileViewer file={file} startEditing={editing} onClose={close}
      onDirtyChange={onEditorDirtyChange} {...deviceActions(dialog.copy, applyCopy)} />
    const isRemote = target.side === 'remote'
    const unavailable = isRemote && (!remote.target.ready || remote.target.key !== target.key)
    const reason = !unavailable ? undefined : remote.target.fileError ? '远程文件服务暂不可用'
      : !host?.connected ? '连接已断开' : '原主机或连接已变化'
    return <FileViewer file={file} startEditing={editing} onClose={close} onDirtyChange={onEditorDirtyChange}
      unavailable={reason}
      onSaveAs={isRemote && canSaveAs() ? (text, expected) => applyCopy(() => saveRemoteCopy(file, text, expected)) : undefined}
      onSave={unavailable ? undefined : async (text, expected) => {
        const next = await saveDocument(api, verify(target), path, text, expected)
        if (isRemote) {
          const current = live.current.panes.remote.target
          if (!current.ready || current.key !== target.key) throw new Error('保存期间连接已变化，请重新打开远程文件核对结果。')
        }
        live.current.panes[target.side].replace(target.key, path, next.saved)
        setPopup({ ...dialog, file: next.file })
        return next.file
      }}
      onReload={unavailable ? undefined : async () => {
        verify(target)
        const data = await api.read(target.host, target.side, path, '')
        const next = await asDocument(verify(target), path, data, '')
        verify(target)
        live.current.panes[target.side].replace(target.key, path, {
          name: data.name, kind: data.kind, revision: data.revision, bytes: data.bytes, mtime: data.mtime,
        })
        setPopup({ ...dialog, file: next })
        return next
      }}
      onInsert={!isRemote || unavailable ? undefined : async expected => {
        verify(target)
        const epoch = insertEpoch.current
        const fresh = await api.version(target.host, target.side, path, expected.revision)
        checkInsert(epoch)
        verify(target)
        if (!live.current.props.active || fresh.kind !== 'file' || fresh.name !== expected.name ||
          fresh.bytes !== expected.bytes || fresh.revision !== expected.revision) {
          throw new Error('文件已变化，请重新载入后再插入路径')
        }
        close()
        onInsertPath(target.host, absolute(target, path))
      }} />
  }
  const get = commands(current, peer(current), current.selected, blocked, rootLocked)
  function toolbar(command: Command, style = '') {
    const { Icon, disabled, title, label } = get(command)
    return <button className={'btn fm-action fm-' + command + ' ' + style} type="button" title={title}
      aria-label={label} disabled={disabled} onClick={() => run(current, command)}>
      <Icon size={16} /><span>{label}</span>
    </button>
  }
  function context(pos: Menu) {
    const pane = panes[pos.side]
    if (pane.target.key !== pos.key || pane.view.path !== pos.dir) return null
    const choice = commands(pane, peer(pane), pos.entries, blocked, rootLocked)
    const actions: (ViewerAction | null)[] = []
    const group = (...items: Command[]) => {
      const relevant = items.filter(key => !choice(key).disabled)
      if (!relevant.length) return
      if (actions.length) actions.push(null)
      for (const key of relevant) {
        const { Icon, disabled, label } = choice(key)
        actions.push({ label, disabled, icon: <Icon size={15} className={key === 'delete' ? 'rf-remove-icon' : undefined} />, onClick: () => {
          handle(pane)?.focus()
          run(pane, key, pos.entries)
        } })
      }
    }
    const one = pos.entries.length === 1
    if (pos.entries.length) {
      if (pos.more) group(...(!choice('edit').disabled ? ['open' as const] : []), 'copy')
      else if (one) group('open', ...(!choice('edit').disabled ? ['edit' as const] : []),
        ...(!choice('insert').disabled ? ['insert' as const] : []), 'transfer', 'copy')
      else group('transfer', 'copy')
      if (one) group('rename', 'move', 'delete')
      else group('move', 'delete')
    }
    if (pane.target.ready) group('new')
    if (pos.more || !pos.entries.length) {
      if (pane.target.ready) group('pick', 'home', 'refresh', 'path', 'filter')
      else group('pick')
    }
    return createPortal(<ViewerMenu stable x={pos.x} y={pos.y} actions={actions} close={restore => {
      setMenu(null)
      if (restore) handle(pane)?.focus()
    }} />, document.body)
  }

  const singleChoice = current.selected.length === 1 && current.selected[0].kind !== 'link'
  const chosenFiles = current.selected.length > 0 && current.selected.every(e => e.kind === 'file')
  return <div className="fm-root rf-root" data-layout={layout} onDragOver={e => e.preventDefault()} onDrop={e => e.preventDefault()}>
    <div className="rf-frame">
      <div className="fm-commands">
        <div className="fm-bar"><h1>文件</h1>
          <div className="fm-toolbar" role="group" aria-label="文件操作">
            {toolbar('device')}
            {!current.selected.length && current.usable && current.view.entries.length > 0 && toolbar('new', 'ghost')}
            <button className="btn ghost fm-action fm-more" data-viewer-menu="" aria-label="更多文件操作" title="更多文件操作"
              aria-haspopup="menu" aria-expanded={!!menu?.more} disabled={blocked || (!current.target.ready && rootLocked)} onClick={e => {
                const rect = e.currentTarget.getBoundingClientRect()
                setMenu(menu ? null : { side, x: rect.left, y: rect.bottom + 4, key: current.target.key,
                  dir: current.view.path, entries: current.selected, more: true })
              }}><MoreHorizontal size={17} /><span>更多</span></button>
            <span className="fm-toolbar-space" />
            {singleChoice && toolbar(get('edit').disabled ? 'open' : 'edit', 'ghost')}
            {singleChoice && side === 'remote' && toolbar('insert')}
            {layout === 'split' && (chosenFiles || current.view.error) &&
              toolbar('transfer', chosenFiles && peer(current).usable ? 'primary' : '')}
          </div>
        </div>
        <div className="fm-tabs" role="group" aria-label="文件窗格">
          {([remote, local]).map(pane => {
            const { side: which, title } = pane.target
            const dest = drag && drag.side !== which && pane.usable
            return <button key={which} aria-label={title} title={title} aria-pressed={side === which}
              className={dest ? 'fm-tab-destination' : ''} onClick={() => setSide(which, true)}
              onDragOver={e => { if (dest) e.preventDefault() }}
              onDrop={e => { e.preventDefault(); if (dest) drop(pane, pane.view.path) }}>
              {which === 'local' ? <HardDrive size={16} /> : <Server size={16} />}
              <span>{dest && (which === 'local' ? '下载到' : '上传到')}{title}</span>
            </button>
          })}
        </div>
      </div>
      <div className="fm-panes">
        {([remote, local]).map(pane => {
          const which = pane.target.side
          return <BrowserPane key={which} ref={which === 'remote' ? remoteRef : localRef} browser={pane}
            active={active && !hidden[which]} focused={which === side} blocked={blocked} rootLocked={rootLocked}
            closed={hidden[which]} togglePane={() => showPane(which, hidden[which])}
            allowRetry={!!props.onRetryFiles} retrying={!!props.retryingFiles}
            focus={() => { if (active && !blocked && !popup && !restoreList.current) setSide(which, true) }}
            run={(command, entries) => run(pane, command, entries)}
            menu={(x, y, entries) => setMenu({ x, y, entries, key: pane.target.key, dir: pane.view.path, side: which, more: false })}
            drag={drag} startDrag={setDrag} drop={path => drop(pane, path)} />
        })}
      </div>
    </div>
    <TransferPanel queue={queue} visible={active} showEmpty={layout === 'split'} hosts={hosts} blocked={blocked} expanded={expanded} toggle={() => expand(v => !v)}
      cancel={id => void queue.cancel(id)} retryable={allow} clear={ids => { queue.clear(ids); if (!queue.jobs.length) expand(false) }}
      retry={retry} />
    {menu && active && context(menu)}
    {pending && active && <Modal title="文件操作" width={390} onClose={cancelPending}>
      <p className="rf-wait"><LoaderCircle className="rf-spin" size={18} />{pending.message}</p>
    </Modal>}
    {popup?.kind === 'file' ? viewer(popup)
      : popup?.kind === 'copy' ? <Modal title="复制路径" onClose={close}>
        <div className="fm-form"><p>剪贴板不可用，请手动复制以下路径。</p>
          <textarea className="input" data-autofocus readOnly value={popup.paths} rows={4} onFocus={e => e.currentTarget.select()} />
        </div></Modal>
        : popup && <ConfirmationDialog action={popup} submit={value => submit(popup, value)} close={close} />}
  </div>
}
