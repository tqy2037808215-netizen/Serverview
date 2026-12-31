import type { FileItem, FilesAPI, Peer, TransferProgress } from '../types'
import { MAX_TEXT_BYTES } from '../../viewer/content'
import { checkedDirectory } from './browser'
import {
  checkSegment, childPath, endpoint, errorText, exactItem, fileKey, metadata, parentPath,
  requireItem, requireReady, type Endpoint,
} from './paths'

export type Plan = {
  from: Endpoint
  to: Endpoint
  entry: FileItem
  path: string
  dest: string
  replace: string
  prior?: FileItem
  localId?: string
}

export type Job = Plan & {
  id: string
  batch?: string
  state: 'queued' | 'running' | 'cancelling' | 'checking' | 'error' | 'cancelled' | 'done'
  done: number
  speed: number
  reported?: TransferProgress['state']
  error?: string
}

export const ongoing = (j: Job) => !['done', 'error', 'cancelled'].includes(j.state)
export const remoteSide = (p: Plan) => p.from.side === 'remote' ? p.from : p.to
export const peerId = (p: Plan) => remoteSide(p).host
export const direction = (p: Plan) => p.from.side === 'local' ? '上传' : '下载'
const historySize = 40
// Reserve room for *every* active transfer to fail, including when an
// entire directory loses its connection. Never evict unresolved errors.
const pendingLimit = 20_000
const routeLimit = 24 * 1024 * 1024 // UTF-16 units, in addition to the fixed record count
const unavailable = '原连接或本机目录已变化，请重新选择'

function routeSize(plan: Plan) {
  return plan.path.length + plan.dest.length + plan.from.key.length + plan.to.key.length +
    plan.entry.name.length + plan.entry.revision.length + plan.replace.length +
    (plan.localId?.length ?? 0) + (plan.prior?.name.length ?? 0)
}

export function available(plan: Plan, hosts: Peer[], localRoot: string | null) {
  const peer = hosts.find(p => p.id === peerId(plan))
  if (!peer?.connected || peer.fileError) return false
  const from = endpoint(plan.from.side, peer, localRoot)
  const to = endpoint(plan.to.side, peer, localRoot)
  return from.ready && to.ready && from.key === plan.from.key && to.key === plan.to.key
}

/** Only an explicit retry can propose a new ID. Require one unambiguous
 * file service with the same endpoint and previously verified pin. */
export function retryTarget(job: Job, hosts: Peer[], localRoot: string | null): Endpoint | null {
  if (job.state !== 'error' && job.state !== 'cancelled') return null
  const local = job.from.side === 'local' ? job.from : job.to
  if (!localRoot || local.root !== localRoot) return null
  const old = remoteSide(job)
  const current = hosts.find(h => h.id === old.host)
  if (current?.connected) {
    const target = endpoint('remote', current, localRoot)
    return target.ready && target.key === old.key ? target : null
  }
  if (!old.verifiedPeer) return null
  let match: Endpoint | null = null
  for (const peer of hosts) {
    if (!peer.id || peer.id === old.host || !peer.connected || peer.fileError) continue
    const target = endpoint('remote', peer, localRoot)
    if (target.verifiedPeer !== old.verifiedPeer || !target.ready) continue
    if (match) return null
    match = target
  }
  return match
}

export async function planTransfers(api: FilesAPI, from: Endpoint, dir: string, entries: FileItem[], to: Endpoint,
  dest: string, guard = () => {}, expectedLocalId?: string) {
  if (from.side === to.side || !entries.length) throw new Error('请选择需要传输的文件')
  requireReady(to)
  const keys = new Set<string>()
  for (const item of entries) {
    requireItem(from, item)
    if (item.kind !== 'file') throw new Error('请进入目录，选择其中的文件传输')
    checkSegment(to, item.name, true)
    const key = fileKey(to, item.name)
    if (keys.has(key)) throw new Error('目标无法区分所选文件名，请分开传输或改名')
    keys.add(key)
  }
  const prepare = await prepareDestination(api, from, dir, to, dest, guard, expectedLocalId)
  const plans: Plan[] = []
  for (const entry of entries) plans.push(await prepare(entry))
  return plans
}

async function prepareDestination(api: FilesAPI, from: Endpoint, dir: string, to: Endpoint,
  dest: string, guard: () => void, expectedLocalId?: string) {
  guard()
  const listing = await api.list(to.host, to.side, dest)
  guard()
  const contents = checkedDirectory(to, dest, listing)
  const localId = to.side === 'local' ? listing.rootId : undefined
  if (expectedLocalId && localId !== expectedLocalId) throw new Error('本机目标目录已更换，请重新选择文件')
  const existing = new Map(contents.map(e => [fileKey(to, e.name), e]))
  return async (entry: FileItem): Promise<Plan> => {
    guard()
    const conflict = existing.get(fileKey(to, entry.name))
    if (conflict && (conflict.kind !== 'file' || !conflict.revision)) {
      throw new Error('目标已有同名目录、链接或无法核对的项目，请更换目录')
    }
    const path = childPath(dir, entry.name)
    const targetPath = childPath(dest, conflict?.name || entry.name)
    const [source, prior] = await Promise.all([
      exactItem(api, from, path, entry),
      conflict && exactItem(api, to, targetPath, conflict),
    ])
    guard()
    return { from, to, entry: source, path, dest: targetPath, replace: prior?.revision || '', prior, localId }
  }
}

// The bridge hashes the live connection ID into the metadata revision. On
// reconnect compare size, mtime and (for small files) the full content digest.
function sameVersion(a: FileItem, b: FileItem, newConnection: boolean) {
  if (a.kind !== 'file' || b.kind !== 'file' || a.name !== b.name ||
    !Number.isSafeInteger(a.bytes) || a.bytes < 0 || a.bytes !== b.bytes ||
    !Number.isSafeInteger(a.mtime) || a.mtime !== b.mtime) return false
  if (!newConnection) return a.revision === b.revision
  if (a.bytes > MAX_TEXT_BYTES) return true
  const digest = (value: string) => value.indexOf('~') > 0 ? value.slice(value.indexOf('~') + 1) : ''
  const before = digest(a.revision)
  return !!before && before === digest(b.revision)
}

export function targetChanged(original: Plan, fresh: Plan) {
  if (original.dest !== fresh.dest) return true
  if (!original.prior || !fresh.prior) return original.replace !== fresh.replace
  return !sameVersion(original.prior, fresh.prior, original.to.host !== fresh.to.host)
}

function matchesRetry(original: Job, next: Plan) {
  const old = remoteSide(original), current = remoteSide(next)
  const local = original.from.side === 'local' ? original.from : original.to
  const grant = next.from.side === 'local' ? next.from : next.to
  return original.from.side === next.from.side && original.to.side === next.to.side &&
    local.key === grant.key && (!original.localId || original.localId === next.localId) &&
    original.path === next.path && fileKey(next.to, original.dest) === fileKey(next.to, next.dest) &&
    sameVersion(original.entry, next.entry, original.from.host !== next.from.host) &&
    (current.host === old.host ? current.key === old.key : !!old.verifiedPeer && current.verifiedPeer === old.verifiedPeer)
}

export type SkippedRetry = { job: Job; reason: string }

/** Retry only explicit members of one original submission. Fetch each
 * directory once, then check the selected file versions independently. */
export async function reviewRetries(api: FilesAPI, batch: Job[], target: Endpoint, guard = () => {}) {
  const job = batch[0]
  if (!job || batch.length > 1 && (!job.batch || batch.some(other =>
    other.batch !== job.batch || other.state !== 'error' || other.from.key !== job.from.key ||
    other.to.key !== job.to.key || other.localId !== job.localId ||
    parentPath(other.path) !== parentPath(job.path) || parentPath(other.dest) !== parentPath(job.dest)))) {
    throw new Error('原批次、连接或目录不一致，请分别重试')
  }
  const original = remoteSide(job)
  if ((job.state !== 'error' && job.state !== 'cancelled') || target.side !== 'remote' || !target.ready ||
    (target.host === original.host ? target.key !== original.key
      : !original.verifiedPeer || target.verifiedPeer !== original.verifiedPeer)) {
    throw new Error('无法核对原主机身份，请重新选择文件')
  }
  const from = job.from.side === 'remote' ? target : job.from
  const to = job.to.side === 'remote' ? target : job.to
  const newSource = from.host !== job.from.host
  const dir = parentPath(job.path)
  guard()
  const source = checkedDirectory(from, dir, await api.list(from.host, from.side, dir))
  guard()
  const current = new Map(source.map(entry => [entry.name, entry]))
  const plans: Plan[] = []
  const approved: Job[] = []
  const skipped: SkippedRetry[] = []
  const keys = new Set<string>()
  let prepare: Awaited<ReturnType<typeof prepareDestination>> | undefined
  for (const original of batch) {
    guard()
    const entry = current.get(original.entry.name)
    if (!entry || entry.kind !== 'file' || entry.bytes !== original.entry.bytes || entry.mtime !== original.entry.mtime ||
      (!newSource && metadata(entry.revision) !== metadata(original.entry.revision))) {
      skipped.push({ job: original, reason: '源文件已变化，请重新选择' })
      continue
    }
    requireItem(from, entry)
    checkSegment(to, entry.name, true)
    const key = fileKey(to, entry.name)
    if (childPath(dir, entry.name) !== original.path || fileKey(to, childPath(parentPath(job.dest), entry.name)) !== fileKey(to, original.dest)
      || keys.has(key)) throw new Error('原批次路径不一致或目标重名，请分别重试')
    keys.add(key)
    prepare ??= await prepareDestination(api, from, dir, to, parentPath(job.dest), guard, job.localId)
    try {
      const plan = await prepare(entry)
      if (!sameVersion(original.entry, plan.entry, newSource)) throw new Error('源文件内容已变化，请重新选择')
      plans.push(plan)
      approved.push(original)
    } catch (reason) {
      guard()
      skipped.push({ job: original, reason: errorText(reason) })
    }
  }
  return { plans, approved, skipped }
}

type Runtime = {
  api: FilesAPI
  available: (plan: Plan) => boolean
  change: (jobs: Job[]) => void
  committed: (job: Job) => void
  warn: (text: string, recorded?: boolean) => void
}

/** All work captures the two roots and the originating peer before enqueue.
 * Progress is advisory. Only the transfer promise confirms final publication. */
export class TransferQueue {
  // [active][unresolved failures][recent cancellations and successes].
  // Each group is contiguous so the UI can page directly into the snapshot.
  private current = { jobs: [] as Job[], count: 0, errors: 0 }
  private batchCounts?: Map<string, number>
  private readonly subscribers = new Set<() => void>()
  get jobs() { return this.current.jobs }
  get count() { return this.current.count }
  get errors() { return this.current.errors }
  snapshot = () => this.current
  subscribe = (notify: () => void) => {
    this.subscribers.add(notify)
    return () => { this.subscribers.delete(notify) }
  }
  runtime?: Runtime

  checkCapacity(added: number) {
    if (this.count + this.errors + added > pendingLimit) {
      throw new Error('传输中和中断的任务合计最多 20,000 项，请分批传输，或先重试、清理中断记录。')
    }
  }

  failures(job: Job) {
    if (job.state !== 'error' || !job.batch) return []
    return this.jobs.slice(this.count, this.count + this.errors).filter(j => j.batch === job.batch)
  }

  batchSize(job: Job) {
    if (job.state !== 'error' || !job.batch || this.errors < 2) return 0
    if (!this.batchCounts) {
      this.batchCounts = new Map()
      for (let i = this.count; i < this.count + this.errors; i++) {
        const id = this.jobs[i].batch
        if (id) this.batchCounts.set(id, (this.batchCounts.get(id) ?? 0) + 1)
      }
    }
    return this.batchCounts.get(job.batch) ?? 0
  }

  enqueue(plans: Plan[], retry?: string | string[]) {
    const order = typeof retry === 'string' ? [retry] : retry ?? []
    const ids = new Set(order)
    const retired = retry ? this.jobs.filter(j => ids.has(j.id) && (j.state === 'error' || j.state === 'cancelled')) : []
    if (retry) {
      const records = new Map(retired.map(j => [j.id, j]))
      if (!retired.length || retired.length !== order.length || plans.length !== retired.length ||
        retired.length > 1 && retired.some(j => !j.batch || j.batch !== retired[0].batch || j.state !== 'error') ||
        plans.some((plan, i) => !matchesRetry(records.get(order[i])!, plan))) {
        throw new Error('原重试记录或路径已变化，请重新核对')
      }
    }
    const retiringError = retired.filter(j => j.state === 'error').length
    this.checkCapacity(plans.length - retiringError)
    let remaining = routeLimit
    for (let i = 0; i < this.count + this.errors; i++) {
      if (!ids.has(this.jobs[i].id)) remaining -= routeSize(this.jobs[i])
    }
    for (const plan of plans) remaining -= routeSize(plan)
    if (remaining < 0) throw new Error('队列中的文件路径过多，请分批传输，或先重试、清理中断记录。')
    const active = this.jobs.slice(0, this.count)
    const reserved = new Map<string, Set<string>>()
    const reserve = (plan: Plan) => {
      const paths = reserved.get(plan.to.key) ?? new Set<string>()
      const key = fileKey(plan.to, plan.dest)
      if (paths.has(key)) throw new Error('该目标已在传输队列中')
      paths.add(key)
      reserved.set(plan.to.key, paths)
    }
    for (const job of active) reserve(job)
    const batchId = crypto.randomUUID()
    const batch = plans.map((plan): Job => {
      if (!this.runtime?.available(plan)) throw new Error(unavailable)
      reserve(plan)
      return { ...plan, id: crypto.randomUUID(), batch: batchId, state: 'queued', done: 0, speed: 0 }
    })
    const history = this.jobs.slice(this.count).filter(j => !ids.has(j.id))
    this.publish([...active, ...batch, ...history], active.length + batch.length, this.errors - retiringError)
    this.pump()
  }

  // Confirmation captures IDs, not an index range. Late failures and newly
  // completed retries must survive a stale clear dialog.
  clear(approved?: ReadonlySet<string>) {
    const keep = approved
      ? this.jobs.filter((job, index) => index < this.count || !approved.has(job.id))
      : this.jobs.slice(0, this.count + this.errors)
    this.publish(keep, this.count, keep.reduce((n, job) => n + Number(job.state === 'error'), 0))
  }

  private publish(next: Job[], count = this.count, errors = this.errors) {
    const changed = count !== this.count
    if (errors !== this.errors) this.batchCounts = undefined
    this.current = { jobs: next, count, errors }
    if (changed) this.runtime?.change(next)
    for (const notify of this.subscribers) notify()
  }

  private update(id: string, patch: Partial<Job>) {
    const index = this.jobs.findIndex(j => j.id === id)
    if (index < 0) return
    const next = this.jobs.slice()
    next[index] = { ...next[index], ...patch }
    this.publish(next)
  }

  private pump() {
    const active = this.jobs.slice(0, this.count)
    let available = 2 - active.filter(j => j.state !== 'queued').length
    const abandoned = new Set<string>()
    const failed: Job[] = []
    for (const job of active) {
      if (!this.runtime || available <= 0) break
      if (job.state !== 'queued') continue
      if (!this.runtime.available(job)) {
        abandoned.add(job.id)
        failed.push({ ...job, state: 'error', error: unavailable })
        continue
      }
      available--
      this.update(job.id, { state: 'running' })
      void this.send(job, this.runtime.api)
    }
    // A dropped connection can invalidate thousands of waiting files at
    // once. Publish one bounded history instead of recursively rechecking
    // and re-rendering the whole queue once per invalid entry.
    if (abandoned.size) {
      const rest = this.jobs.slice(0, this.count).filter(j => !abandoned.has(j.id))
      const prior = this.jobs.slice(this.count, this.count + this.errors)
      const recent = this.jobs.slice(this.count + this.errors)
      this.publish([...rest, ...prior, ...failed, ...recent], rest.length, prior.length + failed.length)
      this.runtime?.warn(abandoned.size + ' 项未传输，' + unavailable, true)
    }
  }

  private async send(job: Job, api: FilesAPI) {
    try {
      await api.transfer(peerId(job), {
        job: job.id, from: job.from.side, path: job.path, to: job.dest,
        revision: job.entry.revision, replace: job.replace,
        ...(job.localId ? { localId: job.localId } : {}),
      })
      const current = this.jobs.find(j => j.id === job.id)
      if (current?.reported === 'cancelled') this.finish(job.id, 'cancelled')
      else if (current?.reported === 'error') this.finish(job.id, 'error', current.error || '传输结果不一致，请核对目标文件')
      else this.finish(job.id, 'done')
    } catch (error) {
      const current = this.jobs.find(j => j.id === job.id)
      if (current?.reported === 'cancelled') this.finish(job.id, 'cancelled')
      else this.finish(job.id, 'error', current?.error || errorText(error))
    }
  }

  private finish(id: string, state: 'done' | 'error' | 'cancelled', error?: string) {
    const index = this.jobs.findIndex(j => j.id === id)
    if (index < 0 || index >= this.count) return
    const current = this.jobs[index]
    const job = {
      ...current, state, error, speed: 0, done: state === 'done' ? current.entry.bytes : current.done,
    }
    const next = this.jobs.slice()
    const count = this.count - 1
    next.splice(index, 1)
    next.splice(count + this.errors, 0, job)
    const errors = this.errors + Number(state === 'error')
    if (next.length > count + errors + historySize) {
      let evict = next.length - 1
      while (evict >= count + errors && next[evict].state !== 'done') evict--
      next.splice(evict < count + errors ? next.length - 1 : evict, 1)
    }
    this.publish(next, count, errors)
    if (state === 'done') this.runtime?.committed(job)
    else if (state === 'error') this.runtime?.warn('传输未完成，请查看传输队列', true)
    // Promise rejection and bridge responses may occur in the same turn.
    queueMicrotask(() => this.pump())
  }

  progress(event: TransferProgress) {
    const current = this.jobs.find(j => j.id === event.job)
    if (!current || peerId(current) !== event.host || !ongoing(current) || current.state === 'queued'
      || current.state === 'checking') return
    const done = Number.isFinite(event.done)
      ? Math.max(current.done, Math.min(current.entry.bytes, Math.floor(event.done))) : current.done
    const speed = event.state === 'running' && Number.isFinite(event.speed) ? Math.max(0, event.speed) : 0
    const mismatch = event.state === 'done' && (event.done !== current.entry.bytes || event.total !== current.entry.bytes)
    const error = mismatch ? '传输字节数不符，请核对目标文件' : event.error?.slice(0, 400)
    if (event.state === 'running' && current.reported === 'running' &&
      current.done === done && current.speed === speed && current.error === error) return
    this.update(current.id, {
      done, speed, reported: mismatch ? 'error' : event.state,
      error,
      state: event.state !== 'running' ? 'checking' : current.state,
    })
  }

  async cancel(id: string) {
    const job = this.jobs.find(j => j.id === id)
    if (!job || !this.runtime) return
    if (job.state === 'queued') { this.finish(id, 'cancelled'); return }
    if (job.state !== 'running') return
    this.update(id, { state: 'cancelling' })
    try { await this.runtime.api.cancel(peerId(job), id) }
    catch (error) {
      if (this.jobs.find(j => j.id === id)?.state !== 'cancelling') return
      this.update(id, { state: 'running' })
      this.runtime?.warn(errorText(error))
    }
  }
}
