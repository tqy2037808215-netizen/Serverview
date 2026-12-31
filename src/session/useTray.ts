import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ToastFn } from '../types'
import type { DesktopChannel, ServerMessage } from './channel'
import type { DesktopOptions } from './options'
import type { RefreshState } from './refresh'
import type { Peer } from './types'

type State = {
  api: DesktopChannel
  options: DesktopOptions
  remote: {
    readonly state: RefreshState
    start: (id:string) => void
    pause: (id:string) => void
    pauseAll: () => void
    resumeAll: () => void
  }
  refresh: RefreshState
  hosts: Peer[]
  transfers: number
  sessions: number
  dark: boolean
  offline: boolean
  toast: ToastFn
  settings: () => void
}

// The focus in the foreground is deliberately irrelevant. For multi-host
// mode there may be several running streams and no single owner.
function menuState(state: RefreshState, online: ReadonlySet<string>, offline: boolean) {
  const {primary, owner, running, pending, uncertain, switching, changing} = state
  const multi = state.multi === true
  const busy = pending || uncertain || switching || changing?.length
  const status = offline ? 'none' : busy ? 'busy' : multi
    ? !online.size ? 'none' : !running || running.some(id => !online.has(id)) ? 'busy'
      : running.length ? 'active' : 'paused'
    : !primary || !online.has(primary) ? 'none' : owner === primary ? 'active' : !owner ? 'paused' : 'busy'
  const groupPaused = multi && status === 'paused' && state.groupPaused === true
  // This key stays inside the renderer. Same-size replacements, a transient
  // disconnect and a full rotation back to the original IDs revoke a menu.
  const scope = JSON.stringify([state.membershipVersion, multi, primary, owner,
    multi && running ? [...running].sort() : null, groupPaused, status])
  return {multi, status, groupPaused, scope}
}

export function useTray({api,options,remote,refresh,hosts,transfers,sessions,dark,offline,toast,settings}: State) {
  const [available, changeAvailability] = useState(false)
  const registered = useRef(false)
  const [registration,register] = useState(0)
  const revision = useRef(0)
  function setAvailable(next:boolean) {
    // WebView2 may dispatch the loss and a previously queued menu command
    // in one React batch. Invalidate immediately, before the next paint.
    ++revision.current
    registered.current=next
    changeAvailability(next)
    if(next)register(n=>n+1)
  }
  useLayoutEffect(() => {
    let hidden = api.windowHidden, generation = api.windowGeneration
    return api.onWindowState(next => {
      if (next.hidden === hidden && next.generation === generation) return
      hidden = next.hidden
      generation = next.generation
      if (!registered.current) return
      // Native hide/restore and an old click can arrive in one React batch.
      // Drop that click now, then give newly opened background menus a key.
      ++revision.current
      register(n => n + 1)
    })
  }, [api])
  const {trayOnClose,trayOnMinimize,trayActivity} = options
  const online = useMemo(() => new Set(hosts.filter(h => h.connected && h.id !== 'local').map(h => h.id).sort()), [hosts])
  const members = JSON.stringify([...online])
  const {multi, status, groupPaused, scope} = menuState(refresh, online, offline)
  const connections = trayActivity ? online.size : 0
  const shownTransfers = trayActivity ? transfers : 0
  const shownSessions = trayActivity ? sessions : 0

  // Only anonymous counters cross into the Windows shell. The identity is
  // intentionally a dependency even when A and B have the same status.
  useLayoutEffect(()=>{
    if (!available) return
    const next = ++revision.current
    void api.call('tray.state',{
      revision:next, refresh:status, trayOnClose, trayOnMinimize, trayActivity, dark,
      connections, transfers:shownTransfers, sessions:shownSessions,
      ...(multi ? { multiRefresh:true, groupPaused } : {}),
    }).catch(()=>{
      if (next === revision.current) {
        setAvailable(false)
        toast('系统托盘暂不可用，窗口将保留在任务栏。','error')
      }
    })
  },[available,registration,api,scope,members,connections,shownSessions,shownTransfers,trayOnClose,trayOnMinimize,trayActivity,dark,toast])

  function receive(event: Extract<ServerMessage,{type:'tray'}>) {
    if (!registered.current) return
    if (event.action==='settings') {
      // Settings is window-scoped. A shell re-registration may have just
      // invalidated the host-specific revision while this menu was open.
      if (!document.querySelector('dialog[open]')) settings()
      return
    }
    if (!available || event.revision!==revision.current || offline || api.unavailable) return
    // Reject actions queued before a host hand-off, reconnection or pause.
    // In particular, the tray can never promote a different machine.
    const current=remote.state
    if (menuState(current,online,offline).scope !== scope) return
    if (event.action==='pause' && status==='active') {
      if (multi) remote.pauseAll()
      else remote.pause(current.primary)
    } else if (event.action==='resume' && status==='paused') {
      if (multi) remote.resumeAll()
      else remote.start(current.primary)
    }
  }
  function hide() {
    if (available) void api.call('tray.hide').catch(()=>toast('无法收起到托盘，窗口保持打开。','error'))
  }
  return {available,setAvailable,receive,hide}
}
