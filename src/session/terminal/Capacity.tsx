import { useCallback, useState, useSyncExternalStore } from 'react'
import { ArrowRight, History, SquareTerminal } from 'lucide-react'
import { Modal } from '../../ui'
import { hostLabel } from '../display'
import { maxSessions, maxTerminalViews, terminalLimit, type Desk, type Session } from './session'
import { terminalName, terminalStatus } from './wire'
import './capacity.css'

export type TerminalPool = {
  desks: Map<string, Desk>
  occupied: number
  views: number
  onLocate?: (hostId: string) => void
}

type Props = {
  pool: TerminalPool
  current: Desk
  canConfirm: () => boolean
  close: () => void
  locate: (session: Session) => void
}

function removable(desk: Desk, s: Session) {
  return s.wire.phase === 'closed' && !desk.removing(s)
}

function label(desk: Desk, s: Session) {
  return (desk.tabOf(s)?.name || terminalName(s.host)) + ' · #' + s.serial
}

// Only this explicit management dialog can inspect multiple host desks.
// Never move a PTY between desks or perform a cross-host close.
export function Capacity({ pool, current, canConfirm, close, locate }: Props) {
  const [selection, setSelection] = useState(() => new Set<string>())
  const [confirm, setConfirm] = useState<Session[] | null>(null)
  const [error, setError] = useState('')
  const subscribe = useCallback((notify: () => void) => {
    const dispose = [...pool.desks.values()].map(d => d.subscribe(notify))
    return () => dispose.forEach(off => off())
  }, [pool])
  // A background terminal can finish opening or fail a close without
  // changing either quota. Subscribe only while viewing the breakdown.
  useSyncExternalStore(subscribe, () => [...pool.desks.values()].map(d => d.snapshot()).join('/'))
  const groups = [...pool.desks.values()].filter(d => d.tabs.length)
    .sort((a, b) => Number(b === current) - Number(a === current))
  const ended = groups.flatMap(d => d.sessions.filter(s => removable(d, s)))
  const picked = ended.filter(s => selection.has(s.id))
  const all = !!ended.length && picked.length === ended.length
  const limit = terminalLimit(pool.occupied, pool.views)
  const back = () => { setConfirm(null); setError('') }
  const clear = () => {
    if (!canConfirm() || !confirm) return
    // A newly ended shell isn't part of an earlier "select all". Check
    // each original object again before touching any history.
    const targets = confirm.map(s => ({ s, desk: pool.desks.get(s.host.id) }))
    if (targets.some(({ desk, s }) => !desk?.tabOf(s) || !removable(desk, s))) {
      setError('所选记录已变化，请返回列表重新核对。')
      return
    }
    for (const { desk, s } of targets) desk!.remove(s, false)
    close()
  }

  if (confirm) return <Modal title={'清除 ' + confirm.length + ' 份回看？'} width={490}
    className="pty-capacity-dialog" onClose={back} key="confirm"
    footer={<><button className="btn" data-autofocus onClick={back}>返回</button>
      <button className="btn danger" onClick={clear} disabled={!!error}>确认清除</button></>}>
    <div className="pty-confirm">
      <p>将关闭下列已结束的终端记录。清除后无法恢复，其他会话不受影响。</p>
      <ul className="pty-remove-list">
        {confirm.map(s => {
          const name = pool.desks.get(s.host.id)?.tabOf(s)?.name || terminalName(s.host)
          return <li key={s.id}>
            <bdi>{hostLabel(s.host)}</bdi>{name !== hostLabel(s.host) && <> · <bdi>{name}</bdi></>} · #{s.serial}
            {s.review && s.review.state !== 'sent' && <strong> · 含粘贴预览</strong>}
          </li>
        })}
      </ul>
      {confirm.some(s => s.review && s.review.state !== 'sent') &&
        <p className="term-error">粘贴预览也会被丢弃。需要保留时，请先返回并定位到原会话。</p>}
      {error && <p className="term-error" role="alert">{error}</p>}
    </div>
  </Modal>

  return <Modal title="管理全部会话" className="pty-capacity-dialog" onClose={close} width={560} key="browse"
    footer={<><button className="btn" data-autofocus onClick={close}>返回终端</button>
      {!!ended.length && <button className="btn danger" disabled={!picked.length}
        onClick={() => { if (canConfirm()) setConfirm(picked) }}>
        清除所选回看{picked.length ? '（' + picked.length + '）' : ''}
      </button>}</>}>
    <div className="pty-capacity">
      <div className="pty-usage">
        <span>运行名额 <b>{pool.occupied} / {maxSessions}</b></span>
        <span>终端及回看 <b>{pool.views} / {maxTerminalViews}</b></span>
      </div>
      <p role="status">{limit ? limit + '。' : ''}
        {pool.occupied >= maxSessions && pool.views >= maxTerminalViews ? '回看空间也已满。请定位到空闲会话，关闭标签或分屏可同时释放两项额度。'
          : pool.occupied >= maxSessions ? '请定位到空闲会话并结束。正在打开、关闭或等待确认的会话仍占用名额。'
          : pool.views >= maxTerminalViews ? '请勾选不再需要的回看，清除后可新建终端。'
            : '已结束的会话只保留回看，不占用运行名额。'}</p>
      {!!ended.length && <button className="pty-select-all" onClick={() => setSelection(all ? new Set() : new Set(ended.map(s => s.id)))}>
        {all ? '取消全选' : '全选已结束会话'}（{ended.length}）
      </button>}
      {!groups.length && <p>当前没有会话。</p>}
      {groups.map(desk => {
        const sessions = desk.sessions
        const host = sessions[0].host
        const occupied = sessions.filter(s => s.wire.phase !== 'closed').length
        return <section key={host.id}>
          <h3><bdi>{hostLabel(host)}</bdi>{desk === current && <em>当前主机</em>}
            <small>占用 {occupied} · 回看 {sessions.length - occupied}</small>
          </h3>
          {sessions.map(s => {
            const ended = removable(desk, s)
            const name = label(desk, s)
            const action = '定位到 ' + hostLabel(s.host) + ' · ' + name
            return <div key={s.id} className="pty-capacity-row">
              {ended ? <input type="checkbox" checked={selection.has(s.id)} aria-label={'选择回看 ' + hostLabel(s.host) + ' · ' + name}
                onChange={() => setSelection(previous => {
                  const next = new Set(previous)
                  if (next.has(s.id)) next.delete(s.id)
                  else next.add(s.id)
                  return next
                })} /> : <SquareTerminal size={16} />}
              <button type="button" disabled={desk !== current && !pool.onLocate} title={action} aria-label={action}
                onClick={() => { if (canConfirm() && desk.tabOf(s)) locate(s) }}>
                <bdi>{desk.tabOf(s)?.name || terminalName(s.host)}</bdi><small>#{s.serial}</small>
                <span data-phase={s.wire.phase}>{ended && <History size={13} />}
                  {ended ? '回看' : terminalStatus(s.host, s.wire.phase)}</span>
                <ArrowRight size={15} />
              </button>
            </div>
          })}
        </section>
      })}
    </div>
  </Modal>
}
