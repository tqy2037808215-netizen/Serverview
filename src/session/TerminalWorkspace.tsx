import { memo, useCallback, useLayoutEffect, useMemo, useState, type Ref } from 'react'
import { Unplug } from 'lucide-react'
import { RealTerminal } from './terminal'
import { maxSessions, maxTerminalViews, type Desk } from './terminal/session'
import type { TerminalPool } from './terminal/Capacity'
import { hostLabel } from './display'
import type { Peer, RealTerminalProps, TerminalController } from './types'

type Count = { total: number; live: number }
type Change = (id: string, field: keyof Count, value: number) => void

// A tab and its split panes belong to one authenticated connection for their
// entire lifetime. Each host keeps its own Desk, not a filtered global tab bar.
const HostTerminals = memo(function HostTerminals({
  host, active, openRequest, controller, report, ...common
}: Omit<RealTerminalProps, 'host'|'onSessionCount'|'onActiveSessionCount'> & {
  host: Peer; controller: Ref<TerminalController>; report: Change; pool: TerminalPool; viewLimit: number
}) {
  const total = useCallback((n: number) => report(host.id, 'total', n), [host.id, report])
  const live = useCallback((n: number) => report(host.id, 'live', n), [host.id, report])
  return <div className="sv-page" hidden={!active}>
    <RealTerminal {...common} ref={controller} active={active} host={host}
      onSessionCount={total} onActiveSessionCount={live} openRequest={openRequest} />
  </div>
})

type Props = Omit<RealTerminalProps, 'host'|'maxSessions'> & {
  hosts: readonly Peer[]
  current: string
  unavailable: boolean
  controller: Ref<TerminalController>
  onVisibleCount: (count: number) => void
  onLocate?: (hostId: string) => void
}

export const TerminalWorkspace = memo(function TerminalWorkspace({
  current, active, hosts, controller, unavailable, openRequest, onSessionCount,
  onActiveSessionCount, onVisibleCount, onLocate, ...common
}: Props) {
  const [desks] = useState(() => new Map<string, Desk>())
  const [counts, setCounts] = useState(() => new Map<string, Count>())
  const report = useCallback<Change>((id, field, value) => {
    setCounts(previous => {
      const old = previous.get(id) ?? { total: 0, live: 0 }
      if (old[field] === value) return previous
      const next = new Map(previous)
      const count = { ...old, [field]: value }
      if (count.total || count.live) next.set(id, count)
      else next.delete(id)
      return next
    })
  }, [])
  const connected = useMemo(() => unavailable ? [] : hosts.filter(h => h.connected), [hosts, unavailable])
  const selected = hosts.find(h => h.id === current)
  const total = connected.reduce((n, h) => n + (counts.get(h.id)?.total ?? 0), 0)
  const live = connected.reduce((n, h) => n + (counts.get(h.id)?.live ?? 0), 0)
  const pool = useMemo(() => ({ desks, occupied: live, views: total, onLocate }), [desks, live, total, onLocate])
  const visible = !unavailable && selected?.connected ? counts.get(current)?.total ?? 0 : 0

  useLayoutEffect(() => {
    onSessionCount(total)
    onActiveSessionCount?.(live)
    onVisibleCount(visible)
  }, [total, live, visible, onSessionCount, onActiveSessionCount, onVisibleCount])
  useLayoutEffect(() => {
    // Disconnection unmounts just that terminal group. A reconnect creates
    // a different id, even when the display name and endpoint are the same.
    if ([...counts.keys()].some(id => !connected.some(h => h.id === id))) {
      setCounts(old => new Map([...old].filter(([id]) => connected.some(h => h.id === id))))
    }
  }, [counts, connected])

  return <>
    {connected.map(peer => {
      const own = counts.get(peer.id)?.total ?? 0
      const shown = active && peer.id === current
      if (!shown && !own) return null
      return <HostTerminals key={peer.id} {...common} host={peer} active={shown}
        maxSessions={maxSessions - live + (counts.get(peer.id)?.live ?? 0)}
        viewLimit={maxTerminalViews - total + own} pool={pool} report={report} controller={shown ? controller : null}
        openRequest={shown && openRequest?.hostId === peer.id ? openRequest : undefined} />
    })}
    {active && (unavailable || !selected?.connected) && <div className="desk-shell-offline">
      <Unplug size={24} />
      <h2>{unavailable ? '连接组件不可用' : (selected ? hostLabel(selected) + ' 已断开' : '主机已断开')}</h2>
      <p>{unavailable ? '恢复连接组件后可新建终端。' : '该主机的会话已关闭。重新连接后可新建终端。'}</p>
      {!unavailable && <button className="btn primary" onClick={common.onConnect}>重新连接</button>}
    </div>}
  </>
})
