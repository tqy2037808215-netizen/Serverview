import { useCallback, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  AlertTriangle, ArrowDown, ArrowDownUp, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, ChevronUp,
  CircleAlert, CircleSlash, ListFilter, LoaderCircle, RotateCcw, X,
} from 'lucide-react'
import { IconButton, Modal } from '../../ui'
import { FileName } from '../../files/controls'
import { displaySize, MAX_TEXT_BYTES } from '../../viewer/content'
import { modified } from '../../viewer/Preview'
import type { FileItem,Peer } from '../types'
import { hostLabel } from '../display'
import { absolute, childPath, errorText, type Endpoint } from './paths'
import { direction, ongoing, peerId, targetChanged, type Job, type Plan, type SkippedRetry, type TransferQueue } from './transfers'

type Mutation = {
  kind: 'new' | 'move' | 'rename' | 'delete'
  target: Endpoint
  dir: string
  entries: FileItem[]
}
export type Confirmation = Mutation | { kind: 'transfer'; plans: Plan[]; retry?: Job[]; skipped?: SkippedRetry[]; expired?: boolean }

const labels = { new: '新建目录', move: '移动', rename: '重命名', delete: '删除' }

const pageSize = 32
const pageCount = (count: number) => Math.ceil(count / pageSize)

// Keep large selections inspectable without mounting several thousand
// file routes or re-rendering every queued job on every progress message.
function RangePicker({label, count, page, choose}: {
  label:string; count:number; page:number; choose:(page:number) => void
}) {
  const total = pageCount(count)
  if (total < 2) return null
  return <div className="rf-range" role="group" aria-label={label + '分页'}>
    <IconButton className="sm" label={label+'上一页'} disabled={page===0} onClick={() => choose(page-1)}><ChevronLeft size={15}/></IconButton>
    <select className="input" value={page} aria-label={label+'显示范围'} onChange={e => choose(Number(e.target.value))}>
      {Array.from({length:total},(_,i) => <option key={i} value={i}>
        {i*pageSize+1}–{Math.min(count,(i+1)*pageSize)} / {count}
      </option>)}
    </select>
    <IconButton className="sm" label={label+'下一页'} disabled={page===total-1} onClick={() => choose(page+1)}><ChevronRight size={15}/></IconButton>
  </div>
}

function Route({ target, path, prior }: { target: Endpoint; path: string; prior?: FileItem }) {
  return <div className="fm-route">
    <b title={prior ? '目标修改时间 ' + modified(prior.mtime) : target.label}>
      {target.label}{prior && ' · 覆盖 ' + displaySize(prior.bytes)}
    </b><code dir="ltr">{absolute(target, path)}</code>
  </div>
}

export function ConfirmationDialog({ action, submit, close }: {
  action: Confirmation
  submit: (input: string) => Promise<void>
  close: () => void
}) {
  const field = useRef<HTMLInputElement>(null)
  const form = useId()
  const [input, setInput] = useState(() => action.kind === 'rename' ? action.entries[0].name
    : action.kind === 'move' ? absolute(action.target, action.dir) : '')
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const [error, setError] = useState<{ message: string }>()
  const failure = useRef<HTMLParagraphElement>(null)
  const edit = action.kind !== 'delete' && action.kind !== 'transfer'
  const skipped = action.kind === 'transfer' ? action.skipped ?? [] : []
  const count = action.kind === 'transfer' ? action.plans.length + skipped.length : action.entries.length
  const emptyRetry = action.kind === 'transfer' && action.plans.length === 0
  const expired = action.kind === 'transfer' && action.expired
  const [page, setPage] = useState(0)
  const start = page * pageSize
  const overwrite = action.kind === 'transfer' ? action.plans.filter(p => p.replace).length : 0
  const risky = !!overwrite || action.kind === 'delete'
  const first = action.kind === 'transfer' ? action.plans[0] ?? skipped[0]?.job : undefined
  const reconnected = action.kind === 'transfer' && !!action.retry?.length && peerId(first!) !== peerId(action.retry[0])
  // Show all conflicts before new names in a long confirmation. Execution
  // still uses the user's original transfer order.
  type RouteInfo = { plan: Plan; original?: Job; reason?: string }
  const valid: RouteInfo[] = action.kind !== 'transfer' ? [] : action.plans.map((plan, i) => ({ plan, original: action.retry?.[i] }))
  const routes: RouteInfo[] = count > pageSize && overwrite || skipped.length
    ? [...valid.filter(row => row.plan.replace), ...skipped.map(s => ({ plan: s.job, reason: s.reason })), ...valid.filter(row => !row.plan.replace)]
    : valid
  const changed = valid.some(({ original, plan }) => original && targetChanged(original, plan))
  const largeSource = reconnected && valid.some(({ plan }) => plan.from.side === 'remote' && plan.entry.bytes > MAX_TEXT_BYTES)
  const largeTarget = reconnected && valid.some(({ plan }) => plan.to.side === 'remote' && (plan.prior?.bytes ?? 0) > MAX_TEXT_BYTES)
  const manual = risky || reconnected || skipped.length > 0
  const name = action.kind === 'transfer' ? direction(first!) : labels[action.kind]
  const title = emptyRetry ? '没有可重试的文件' : (edit ? '' : '确认') + name
  const button = edit ? action.kind === 'rename' ? '保存' : name
    : overwrite ? '确认覆盖并' + name : name + ' ' + (count - skipped.length) + ' 项'
  useLayoutEffect(() => {
    if (action.kind === 'rename' && field.current) {
      const entry = action.entries[0]
      const dot = entry.name.lastIndexOf('.')
      field.current.setSelectionRange(0, entry.kind === 'file' && dot > 0 ? dot : entry.name.length)
    }
  }, [action])
  useLayoutEffect(() => {
    if (!error) return
    const next = edit ? field.current : failure.current
    next?.focus({ preventScroll: true })
    failure.current?.scrollIntoView({ block: 'nearest' })
  }, [error, edit])
  useLayoutEffect(() => {
    if (expired) setError({ message: '连接身份或授权目录已变化，本次确认已失效。请返回重新核对。' })
  }, [expired])
  return <Modal title={title} className="fm-modal rf-modal" width={action.kind === 'transfer' ? 580 : 500}
    onClose={() => { if (!submitting.current) close() }}
    footer={<>
      <button className="btn" disabled={busy} data-autofocus={manual || undefined} onClick={close}>{emptyRetry ? '返回队列' : '取消'}</button>
      {!emptyRetry && <button type="submit" form={form} disabled={busy || expired || (edit && !input.trim())}
        className={'btn ' + (risky ? 'danger' : 'primary')} data-autofocus={!edit && !manual || undefined}>
        {busy && <LoaderCircle className="rf-spin" size={16} />}{busy ? '处理中' : button}
      </button>}
    </>}>
    <form className="fm-form" aria-busy={busy} id={form}
      onKeyDown={e => { if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) e.preventDefault() }}
      onSubmit={async e => {
        e.preventDefault()
        if (submitting.current || emptyRetry || expired) return
        submitting.current = true
        setBusy(true)
        setError(undefined)
        try { await submit(input) }
        catch (reason) { setError({ message: errorText(reason) }); submitting.current = false; setBusy(false) }
      }}>
      {action.kind === 'transfer' ? <>
        <div className="rf-plan-summary">
          <p>{reconnected && '已重连，指纹一致。'}{action.retry ? '从头传输 ' + action.plans.length + ' 项 · ' : <span>共 {count} 个文件 · </span>}
            {displaySize(action.plans.reduce((n, p) => n + p.entry.bytes, 0))}</p>
          <RangePicker label="待确认文件" count={count} page={page} choose={setPage}/>
        </div>
        {skipped.length > 0 && <p className="rf-skipped" role="status">{skipped.length} 项未通过核对，本次跳过并保留中断记录。</p>}
        {(largeSource || largeTarget || changed || overwrite > 0) && <div className="fm-alert"><AlertTriangle size={16} /><span>
          {changed && '目标已变化，请重新核对。'}
          {overwrite ? count > pageSize ? '将覆盖 ' + overwrite + ' 个同名文件，已优先列出。' :
            '传输成功后将替换 ' + overwrite + ' 个同名文件。' : changed && '目标同名文件已不存在，将新建文件。'}
          {(largeSource || largeTarget) && <span>
            {largeSource ? '远程源文件为大文件' : '远程目标为大文件'}，仅核对大小和修改时间。
          </span>}
        </span></div>}
        <div className="fm-list-scroll" key={page}>
          {routes.slice(start,start+pageSize).map(({ plan, original, reason }) => <div key={plan.path} className="fm-transfer-route">
            {reason && <p className="rf-skipped">跳过 · {reason}</p>}
            {original && targetChanged(original, plan) && (count > 1 || original.dest !== plan.dest) && <p className="rf-target-change">
              {count > 1 && '目标已变化'}{original.dest !== plan.dest && <> 原目标 <code>{absolute(original.to, original.dest)}</code></>}
            </p>}
            <Route target={plan.from} path={plan.path} />
            <ArrowDown size={14} />
            <Route target={plan.to} path={plan.dest} prior={reason ? undefined : plan.prior} />
          </div>)}
        </div>
      </> : <>
        {action.kind === 'new' ? <Route target={action.target} path={action.dir} /> : <>
          <b className="fm-source-title">{action.target.label}</b>
          <RangePicker label="待确认项目" count={count} page={page} choose={setPage}/>
          <div className="fm-list-scroll" key={page}>
            {action.entries.slice(start,start+pageSize).map(e => <div key={e.name} className="fm-source-entry">
              <code dir="ltr">{absolute(action.target, childPath(action.dir, e.name))}</code>
            </div>)}
          </div>
        </>}
        {action.kind === 'delete'
          ? <div className="fm-alert"><AlertTriangle size={16} />仅删除文件与空目录，不移入回收站。此操作无法撤销。</div>
          : <div className="fm-field">
            <label htmlFor={form + '-entry'}>{action.kind === 'new' ? '目录名称' : action.kind === 'rename' ? '新名称' : '目标目录'}</label>
            <input className="input" id={form + '-entry'} ref={field} data-autofocus type="text" disabled={busy}
              value={input} onChange={e => { setInput(e.target.value); setError(undefined) }} autoComplete="off" spellCheck={false}
              aria-invalid={!!error} aria-describedby={error ? form + '-error' : undefined} />
            {action.kind === 'move' && <small>{action.target.absoluteRemote
              ? '可输入服务器绝对路径或相对路径，~ 表示主目录。遇到同名项目将停止。'
              : '仅可移动到当前授权目录内，遇到同名项目将停止。'}</small>}
          </div>}
      </>}
      {error && <p className="fm-error" role="alert" id={form + '-error'} ref={failure} tabIndex={-1}>{error.message}</p>}
    </form>
  </Modal>
}

const states = { queued: '等待中', running: '传输中', checking: '核对中', cancelling: '正在取消', done: '已完成', error: '已中断', cancelled: '已取消' }

export function TransferPanel({ queue, visible, showEmpty, hosts, expanded, toggle, cancel, retry, clear, retryable, blocked }: {
  queue: TransferQueue
  visible: boolean
  showEmpty: boolean
  hosts: Peer[]
  expanded: boolean
  toggle: () => void
  cancel: (id: string) => void
  retry: (job: Job, entireBatch?: boolean) => void
  clear: (ids?: ReadonlySet<string>) => void
  retryable: (job: Job) => boolean
  blocked: boolean
}) {
  // Only the visible transfer panel needs the per-packet progress. The queue
  // itself, its count and completion handling stay live while minimized.
  const subscribe = useCallback((notify: () => void) => {
    if (!visible) return () => {}
    const refresh = () => { if (!document.hidden) notify() }
    const unsubscribe = queue.subscribe(refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => { unsubscribe(); document.removeEventListener('visibilitychange', refresh) }
  }, [queue, visible])
  const { jobs, count, errors } = useSyncExternalStore(subscribe, queue.snapshot)
  const [selectedPage, setPage] = useState(0)
  const [onlyErrors, showErrors] = useState(false)
  const [removal, setRemoval] = useState<{ ids: Set<string>; errors: number } | null>(null)
  const errorLabel = useId()
  const previousCount = useRef(count)
  useLayoutEffect(() => {
    if (!errors || !expanded || count > previousCount.current) showErrors(false)
    if (count > previousCount.current) setPage(0)
    previousCount.current = count
    if (!visible) setRemoval(null)
  }, [errors, expanded, count, visible])
  if (!jobs.length && !showEmpty) return null
  const filtered = onlyErrors && !!errors
  const total = filtered ? errors : jobs.length
  const page = Math.max(0, Math.min(selectedPage, pageCount(total)-1))
  const finished = jobs.length - count
  const start = filtered ? count : 0
  const shown = expanded ? jobs.slice(start + page * pageSize, start + Math.min(total, (page + 1) * pageSize)) : []
  const shownBatches = new Set<string>()
  let speed = 0
  for (let index = 0; index < count; index++) speed += jobs[index].speed
  const requestClear = () => {
    if (!errors) { clear(); return }
    const records = jobs.slice(count, filtered ? count + errors : undefined)
    setRemoval({ ids: new Set(records.map(job => job.id)), errors })
  }
  return <section className="fm-queue panel" aria-label="传输队列">
    <div className="fm-queue-head">
      <button type="button" aria-expanded={expanded} aria-label={(expanded ? '收起' : '展开') + '传输队列'}
        title="中断记录保留到重试或清理，另保留最多 40 条已完成或已取消记录" onClick={() => { setPage(0); toggle() }}>
        <ArrowDownUp size={16} /><b>传输队列</b>
        {count > 0 && <span className="fm-count">{count}</span>}
        <span className="fm-queue-note">{count ? displaySize(Math.round(speed)) + '/s'
          : filtered ? '仅看中断' : finished ? finished + ' 条记录' : '选中文件后可上传或下载'}</span>
        {expanded ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
      </button>
      {errors > 0 && <button type="button" className="btn ghost sm rf-only-errors" aria-label="仅看中断"
        aria-pressed={filtered} aria-describedby={errorLabel} title={filtered ? '查看全部传输' : '仅看中断的传输'}
        onClick={() => { setPage(0); showErrors(!filtered); if (!expanded) toggle() }}>
        {filtered ? <X size={14} /> : <ListFilter size={14} />}
        <span className="fm-errors" role="status" id={errorLabel}>{errors} 项中断</span>
      </button>}
      {expanded && finished > 0 && <button className="btn ghost sm" disabled={blocked} onClick={requestClear}>
        {filtered ? '清除中断' : '清除记录'}
      </button>}
    </div>
    {expanded && <RangePicker label="传输队列" count={total} page={page} choose={setPage}/>}
    {expanded && <div className="fm-queue-list" key={String(filtered) + page} onClickCapture={e => {
      // Removing a completed or cancelled row moves a different job under
      // the cursor. A double click must never act on the replacement.
      if (e.detail > 1) { e.preventDefault(); e.stopPropagation() }
    }} onKeyDownCapture={e => {
      if (e.repeat && (e.key === ' ' || e.key === 'Enter')) e.preventDefault()
    }}>
      {!shown.length && <p>暂无传输任务。可在本机与远程目录间拖放文件。</p>}
      {shown.map(job => {
        // Use a new label only for the job's own immutable transport ID.
        // The captured paths, verified identity and retry grant stay pinned.
        const route = (target: Endpoint, path: string) => {
          const peer=target.side==='remote'?hosts.find(h=>h.id===target.host):undefined
          const display=peer?hostLabel(peer)+' · '+peer.user:target.display
          return display+' · '+absolute(target,path)
        }
        const a = route(job.from,job.path)
        const b = route(job.to,job.dest)
        const open = ongoing(job)
        const canRetry = !open && job.state !== 'done' && retryable(job)
        const group = job.state === 'error' && job.batch && !shownBatches.has(job.batch) ? queue.batchSize(job) : 0
        if (group > 1) shownBatches.add(job.batch!)
        const ratio = job.entry.bytes ? Math.min(.999, job.done / job.entry.bytes) : 0
        const Icon = job.state === 'done' ? CheckCircle2 : job.state === 'error' ? CircleAlert : CircleSlash
        return <div className={'fm-job fm-' + job.state} key={job.id}>
          <div className="fm-job-info">
            <div className="fm-job-main"><span>{direction(job)}</span><FileName name={job.entry.name} />
              <small>{displaySize(job.done)} / {displaySize(job.entry.bytes)}</small>
            </div>
            <div className="fm-job-route"><span title={a}>{a}</span><span>→</span><span title={b}>{b}</span></div>
            {open && <progress aria-label={job.entry.name + ' 传输进度'} value={ratio} max={1} />}
          </div>
          <div className="fm-job-actions">
            <span>{!open && <Icon size={14} />}{job.state === 'running'
              ? Math.floor(ratio * 100) + '% · ' + displaySize(Math.round(job.speed)) + '/s' : states[job.state]}</span>
            {open ? <IconButton className="sm" label={'取消传输 ' + job.entry.name}
              disabled={job.state === 'cancelling' || job.state === 'checking'} onClick={() => cancel(job.id)}><X size={16} /></IconButton>
              : job.state !== 'done' && <button className="btn sm" disabled={blocked || !canRetry}
                title={canRetry ? '核对原主机和路径后从头传输' : '请确认本机目录未变，并保留一个与原主机身份和指纹一致的文件连接'}
                onClick={() => retry(job)}><RotateCcw size={13} />重试</button>}
            {group > 1 && <button type="button" className="btn sm" disabled={blocked || !canRetry}
              title={canRetry ? '仅核对同一次传输中断的文件，确认后从头传输' : '请先恢复原主机和本机目录'}
              onClick={() => retry(job, true)}>重试同批 {group} 项</button>}
          </div>
          {job.error && <div className="fm-error">{job.error}</div>}
        </div>
      })}
    </div>}
    {removal && <Modal title="清除传输记录？" width={430} onClose={() => setRemoval(null)}
      footer={<>
        <button className="btn" data-autofocus onClick={() => setRemoval(null)}>取消</button>
        <button className="btn danger" onClick={() => { clear(removal.ids); setRemoval(null); setPage(0) }}>确认清除</button>
      </>}>
      <div className="fm-form">
        <p>将清除 {removal.ids.size} 条记录，其中 {removal.errors} 项中断将失去重试入口。</p>
        <p>文件、正在传输的任务和随后产生的记录不受影响。</p>
      </div>
    </Modal>}
  </section>
}
