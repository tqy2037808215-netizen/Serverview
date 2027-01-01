import { useEffect, useState, useSyncExternalStore } from 'react'
import type { DesktopChannel } from './channel'

export type UpdateState = {
  revision: number
  phase: 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'ready' | 'installing' | 'error'
  version: string
  notes: string
  bytes: number
  total: number
  message: string
  checkedAt: number
  access: boolean
  needsAccess: boolean
}
type Action = 'check' | 'access' | 'open' | 'cancel' | 'download' | 'install' | 'discard'
type Snapshot = { state: UpdateState; sending?: Action; failure?: string; restored?: boolean }
const initial: UpdateState = {
  revision: -1, phase: 'idle', version: '', notes: '', bytes: 0, total: 0,
  message: '', checkedAt: 0, access: false, needsAccess: false,
}

const day = 24 * 60 * 60 * 1000
const checkedKey = 'serverview.update.checked.v1'
const validNumber = (n:number) => Number.isSafeInteger(n) && n>=0
const phases: UpdateState['phase'][] = ['idle','checking','current','available','downloading','ready','installing','error']
function valid(state: UpdateState) {
  return state && validNumber(state.revision) && phases.includes(state.phase) &&
    typeof state.version === 'string' && typeof state.notes === 'string' && typeof state.message === 'string' &&
    validNumber(state.bytes) && validNumber(state.total) && (!state.total||state.bytes<=state.total) &&
    validNumber(state.checkedAt) && state.checkedAt<=8.64e15 &&
    typeof state.access === 'boolean' && typeof state.needsAccess === 'boolean'
}

// A release is always selected by the native client. The page can only refer
// back to the exact revision it displayed, never to a URL, path or credential.
export class SoftwareUpdates {
  private readonly listeners = new Set<() => void>()
  private active = false
  private value: Snapshot = { state:initial }
  private lastCheck = 0
  private api: DesktopChannel
  constructor(api: DesktopChannel) { this.api = api }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }
  private publish(next: Snapshot) {
    this.value = next
    for (const notify of this.listeners) notify()
  }
  snapshot = () => this.value
  badge = () => {
    const { phase, version } = this.value.state
    if (this.value.restored) return 'restored'
    return (phase==='available'||phase==='ready'||phase==='downloading') ? version : ''
  }
  enable() {
    this.active = true
    try {
      const stamp = Number(localStorage.getItem(checkedKey))
      if (validNumber(stamp) && stamp<=Date.now()) this.lastCheck=stamp
    } catch { /* Keep the throttle in memory when storage is unavailable. */ }
  }
  accept(state: UpdateState) {
    if (!this.active || !valid(state) || state.revision<=this.value.state.revision) return
    // The first event after a failed startup trial reports the rollback.
    // Keep that explanation visible instead of silently replacing it 12 s later.
    const restored = this.value.state.revision===-1 && state.phase==='error' && !state.checkedAt && !state.needsAccess
    if (restored || state.phase==='checking') this.recordCheck()
    this.publish({ state, sending:this.value.sending, restored })
  }
  private recordCheck() {
    const now=Date.now()
    if (now>=this.lastCheck && now-this.lastCheck<1000) return
    this.lastCheck = now
    try { localStorage.setItem(checkedKey, String(this.lastCheck)) } catch { /* Session-local backoff. */ }
  }
  delay() {
    const now = Date.now()
    if (!this.lastCheck || now<this.lastCheck) return 0
    return Math.max(0, day-(now-this.lastCheck))
  }
  canCheck() {
    return this.active && !this.value.sending &&
      ['idle','current','available','error'].includes(this.value.state.phase)
  }
  async request(action:Action, displayed:UpdateState, manual=true) {
    const {state,sending}=this.value
    if (!this.active || sending || this.api.windowHidden || document.hidden || state.phase==='installing') return
    const needsRevision = action==='install'||action==='download'||action==='discard'
    if (action==='cancel') {
      if (displayed.phase!==state.phase || !['checking','downloading'].includes(state.phase)) return
    } else if (needsRevision) {
      if (state.revision!==displayed.revision || !state.version) return
      if (action==='install') {
        if (state.phase!=='ready' || this.api.hasPendingWork() ||
            !document.querySelector('.desk[data-update-busy=false]') ||
            !document.querySelector('dialog[open] [data-update-install]:enabled')) return
      } else if (action==='discard') {
        if (state.phase!=='ready') return
      } else if (state.phase!=='available' && state.phase!=='error') return
    } else if (action==='check' && !this.canCheck()) return
    const args = needsRevision ? {revision:state.revision} : action==='check' ? {manual} : {}
    if (action==='check') this.recordCheck()
    this.publish({state, sending:action, restored:this.value.restored})
    let failure = ''
    try {
      if (await this.api.call<boolean>('update.'+action, args)!==true) throw new Error('未确认更新操作，请重试。')
    } catch (e) {
      failure = e instanceof Error ? e.message : '无法完成更新操作，请重试。'
    }
    // A push can precede the command acknowledgement. Never restore the
    // snapshot that was current when the user clicked.
    const latest = this.value.state
    this.publish({state:latest, restored:this.value.restored, failure:latest.revision===state.revision ? failure : undefined})
  }
}

export function useSoftwareUpdates(api:DesktopChannel, enabled:boolean, hidden:boolean) {
  const [updates] = useState(() => new SoftwareUpdates(api))
  const [supported, support] = useState(false)
  const badge = useSyncExternalStore(updates.subscribe, updates.badge)
  useEffect(() => {
    if (!supported || !enabled || hidden) return
    let timer: number | undefined
    function schedule() {
      clearTimeout(timer)
      if (document.hidden || api.windowHidden || !updates.canCheck()) return
      // Delay startup work. A quick minimize/restore, a failed check or a
      // manual check must not result in a second automatic request.
      timer = window.setTimeout(() => {
        if (!updates.delay()) void updates.request('check', updates.snapshot().state, false)
        else schedule()
      }, Math.max(12_000, updates.delay()))
    }
    const off = updates.subscribe(schedule)
    document.addEventListener('visibilitychange',schedule)
    window.addEventListener('focus',schedule)
    schedule()
    return () => {
      off()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange',schedule)
      window.removeEventListener('focus',schedule)
    }
  }, [api, enabled, hidden, supported, updates])
  return {updates, supported, badge, enable:() => {updates.enable(); support(true)}}
}
