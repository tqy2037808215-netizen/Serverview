export type Maybe = number | null
export type ProcessRow = {
  gpu: number
  pid: number
  user: string | null
  name: string | null
  usedMiB: Maybe
  state?: string | null
  parentPid?: Maybe
  uid?: Maybe
  threads?: Maybe
  memoryMiB?: Maybe
  elapsedSec?: Maybe
  cpuSeconds?: Maybe
  /** A transient row capability. Never persisted or accepted as a PID. */
  identity?: string | null
  reason?: string | null
}
export type ProcessApproval = {
  token:string
  pid:number
  gpu:number
  user:string
  name:string
  devices:number[]
  expiresInMs:number
}
export type ProcessOutcome = {state:'exited'|'sent'|'gone'|'uncertain'}
export type ProcessActions = {
  scope: string
  hostLabel: string
  account: string
  kind: 'local'|'ssh'
  canAct: boolean
  /** Recheck the live transport and reading at the instant of a user action. */
  isCurrent?:()=>boolean
  prepare:(row:ProcessRow)=>Promise<ProcessApproval>
  terminate:(row:ProcessRow,token:string)=>Promise<ProcessOutcome>
  refresh:()=>Promise<void>
}
export type ProcessSnapshot = {
  at:number
  status:'ok'|'partial'|'denied'|'unavailable'
  rows:ProcessRow[]
}
export type Mount = {name:string; at:number; usedMiB:Maybe; availableMiB:Maybe; totalMiB:Maybe}
export type LiveGpu = {
  index: number
  name: string
  util: Maybe
  usedMiB: Maybe
  totalMiB: Maybe
  temp: Maybe
  power: Maybe
  limit: Maybe
}

/** Numeric fields are null when unavailable. at = UTC Unix milliseconds of observation. */
export type LiveReading = {
  at: number
  gpus: LiveGpu[]
  gpuIssue?: string | null
  denied?: ('cpu'|'mem'|'disk'|'network')[]
  cpu: Maybe
  memUsedMiB: Maybe
  memTotalMiB: Maybe
  readBps: Maybe
  writeBps: Maybe
  rxBps: Maybe
  txBps: Maybe
  cores?: Maybe[]
  /** Present for non-contiguous CPU numbering only. Rates are keyed by physical index. */
  coreIds?:number[]
  interfaces?: { name: string; rxBps: Maybe; txBps: Maybe }[]
  disks?: { name: string; readBps: Maybe; writeBps: Maybe }[]
  mounts?:Mount[]
  processes?:ProcessSnapshot
}

export type LinuxFrame = {
  at: number
  gpu: string
  stat: string
  meminfo: string
  diskstats: string
  net: string
  processes?:ProcessSnapshot
  mounts?:Mount[]
}
