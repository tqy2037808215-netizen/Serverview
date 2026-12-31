import type { ProcessActions, ProcessApproval, ProcessRow, ProcessSnapshot } from './types'

export type Row = ProcessRow & { key: string }
const validGrant = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(value)
export type Detail = {
  selected: Row
  at: number
  records: Row[]
  source?: Pick<ProcessActions, 'scope' | 'hostLabel' | 'account' | 'kind'>
}

export function displayField(text: unknown) {
  return typeof text === 'string'
    ? text.replace(/[\p{Cc}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu, '�').trim() || null
    : null
}

export function readable(data: ProcessSnapshot) {
  return data.status === 'ok' || data.status === 'partial'
}

function amount(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}
function count(value: unknown) {
  const n = amount(value)
  return Number.isSafeInteger(n) ? n : null
}

export function snapshotRows(data: ProcessSnapshot, cards: number[]) {
  const selected = new Set(cards)
  const occurrences = new Map<string, number>()
  const rows: Row[] = []
  let partial = data.status === 'partial'
  if (!readable(data)) return { rows, partial }
  if (!Array.isArray(data.rows)) return { rows, partial: true }
  for (const value of data.rows) {
    if (!value || !Number.isSafeInteger(value.gpu) || value.gpu < 0 ||
      !Number.isSafeInteger(value.pid) || value.pid <= 0) { partial = true; continue }
    if (selected.size && !selected.has(value.gpu)) continue
    const name = displayField(value.name)
    const user = displayField(value.user)
    const usedMiB = amount(value.usedMiB)
    if (!name || !user || usedMiB === null) partial = true
    // Keep the backend's per-row capability in memory, separate from the
    // public GPU/PID key. A label requiring sanitization cannot prove identity.
    const identity = name === value.name && user === value.user && validGrant(value.identity) ? value.identity : null
    const pair = value.gpu + '-' + value.pid
    const occurrence = occurrences.get(pair) || 0
    occurrences.set(pair, occurrence + 1)
    rows.push({
      gpu: value.gpu, pid: value.pid, name, user, usedMiB, key: pair + '-' + occurrence,
      identity, reason: displayField(value.reason), state: displayField(value.state),
      parentPid: count(value.parentPid), uid: count(value.uid), threads: count(value.threads),
      memoryMiB: amount(value.memoryMiB), elapsedSec: amount(value.elapsedSec), cpuSeconds: amount(value.cpuSeconds),
    })
  }
  return { rows, partial }
}

export function memoryLabel(mib?: number | null) {
  if (mib == null || !Number.isFinite(mib) || mib < 0) return '—'
  if (mib > 0 && mib < .01) return '<0.01 MiB'
  return mib < 1024 ? Number(mib.toFixed(2)) + ' MiB' : Number((mib / 1024).toFixed(2)) + ' GiB'
}

export function durationLabel(seconds?: number | null) {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '—'
  if (seconds < 1) return seconds === 0 ? '0 秒' : '<1 秒'
  const pad = (n: number) => String(n).padStart(2, '0')
  const days = Math.floor(seconds / 86400)
  const time = [Math.floor(seconds / 3600) % 24, Math.floor(seconds / 60) % 60, Math.floor(seconds) % 60]
  return (days ? days + ' 天 ' : '') + time.map(pad).join(':')
}

export function memoryTitle(value: number | null) {
  return value === null ? '此次采样未取得显存占用' : value + ' MiB'
}

export function stamp(at: number) {
  const d = new Date(at)
  if (!Number.isFinite(at) || !Number.isFinite(d.getTime())) return null
  const pad = (n: number) => String(n).padStart(2, '0')
  const day = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
  const clock = pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())
  const milliseconds = '.' + String(d.getMilliseconds()).padStart(3, '0')
  return { iso: d.toISOString(), day, clock, milliseconds, full: day + ' ' + clock + milliseconds }
}

function sameDevices(records: Row[], devices: number[]) {
  if (!Array.isArray(devices) || !devices.length || devices.length !== records.length ||
    new Set(devices).size !== devices.length) return false
  const ids = new Set(records.map(row => row.gpu))
  return ids.size === records.length && devices.every(gpu => ids.has(gpu))
}

export function approved(detail: Detail, approval: ProcessApproval) {
  const row = detail.selected
  return !!approval && validGrant(approval.token) &&
    approval.pid === row.pid && approval.gpu === row.gpu && approval.user === row.user && approval.name === row.name &&
    sameDevices(detail.records, approval.devices) && Number.isSafeInteger(approval.expiresInMs) &&
    approval.expiresInMs > 0 && approval.expiresInMs <= 20_000
}

export function unavailable(detail: Detail, actions: ProcessActions | undefined, rows: Row[], inspecting: boolean, ended: boolean) {
  const { selected: row, source, records } = detail
  if (inspecting) return '图表已锁定或放大，请返回实时再操作。'
  if (ended || !actions?.canAct) return '主机未实时刷新，请检查连接和采样状态。'
  if (!source || !source.scope || source.scope !== actions.scope || source.kind !== actions.kind ||
    source.hostLabel !== actions.hostLabel || source.account !== actions.account) return '连接或采样状态已改变，请重新选择进程。'
  if (row.reason || !row.identity || !row.name || !row.user || row.pid <= 1 || !stamp(detail.at))
    return row.reason || '无法核实进程身份，仅可查看采样快照。'
  if (!actions.hostLabel || actions.kind === 'ssh' && !actions.account) return '无法核实当前登录账号或主机。'
  if (actions.account && actions.account !== row.user) return '仅可结束当前登录账号的进程。'
  const current = rows.filter(item => item.pid === row.pid)
  if (!sameDevices(records, current.map(item => item.gpu))) return '该 PID 的 GPU 记录缺失、重复或已变化，请重新选择。'
  // Ending a process affects every GPU, including rows the user filtered
  // out. Each GPU must still have the grant captured for that same row.
  const latest = new Map(current.map(item => [item.gpu, item]))
  for (const before of records) {
    if (before.reason || !before.identity || before.name !== row.name || before.user !== row.user || before.uid !== row.uid)
      return '该 PID 的多卡记录无法一致核实，请刷新后重新选择。'
    const match = latest.get(before.gpu)
    if (!match || match.reason || match.identity !== before.identity || match.name !== row.name ||
      match.user !== row.user || match.uid !== row.uid) return '进程身份已变化，请刷新并重新选择进程。'
  }
  return ''
}
