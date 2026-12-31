import { SquareTerminal, X } from 'lucide-react'
import { IconButton, Modal } from '../../ui'
import type { Desk, Session, TerminalTab } from './session'
import { terminalName, terminalStatus } from './wire'
import './sessionList.css'

type Props = {
  tabs: readonly TerminalTab[]
  desk: Desk
  selected?: Session
  onChoose: (session: Session) => void
  onCloseSession: (session: Session) => void
  onDismiss: () => void
  manage?: () => void
}

// A split is two independent PTYs. Use the session reference, not the tab
// position, so closing one side never targets its sibling.
export function SessionList({ tabs, desk, selected, onChoose, onCloseSession, onDismiss, manage }: Props) {
  const sessions = tabs.flatMap(tab => tab.panes)
  const live = sessions.filter(s => s.live).length
  const closed = sessions.filter(s => s.wire.phase === 'closed').length
  const pending = sessions.length - live - closed
  return <Modal title="会话列表" className="pty-list-dialog" width={520} onClose={onDismiss}
    footer={manage && <button className="btn" aria-haspopup="dialog" onClick={manage}>管理全部会话</button>}>
    <p className="pty-list-count">{sessions.length} 个会话 · {live} 个{sessions[0]?.host.id === 'local' ? '运行中' : '已连接'}
      {!!pending && ' · ' + pending + ' 个待确认'}{!!closed && ' · ' + closed + ' 份回看'}</p>
    <ul className="pty-session-list">
      {tabs.flatMap(tab => tab.panes.map((session, index) => {
        const current = selected === session
        const host = terminalName(session.host)
        const name = tab.name || host
        const user = session.host.shell ? '本机' : session.host.user
        const origin = tab.name ? host + ' · ' + user : user
        const split = tab.panes.length > 1 ? '分屏 ' + (index + 1) + '/' + tab.panes.length : ''
        const phase = session.wire.phase
        const label = '#' + session.serial + ' · ' + name + ' · ' + origin
        return <li key={session.id} className={current ? 'is-selected' : undefined}>
          <button type="button" className="pty-list-target" data-autofocus={current || undefined}
            aria-current={current || undefined} aria-label={'切换到会话 ' + label}
            title={label} onClick={() => onChoose(session)}>
            <SquareTerminal size={18} />
            <span className="pty-list-name">
              <span><bdi>{name}</bdi><small>#{session.serial}</small>{current && <em>当前</em>}</span>
              <span><bdi>{origin}</bdi>{split && <small>{split}</small>}</span>
            </span>
            <span className="pty-list-state" data-phase={phase}>{terminalStatus(session.host, phase)}</span>
          </button>
          <IconButton className="sm" disabled={phase === 'closing' || desk.removing(session)} label={'关闭会话 ' + label} onClick={() => onCloseSession(session)}>
            <X size={16} />
          </IconButton>
        </li>
      }))}
    </ul>
  </Modal>
}
