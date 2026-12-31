import type { Ref } from 'react'
import { ArrowRight, PlugZap, Server, SquareTerminal, Terminal } from 'lucide-react'
import type { LocalShell, Peer } from '../types'
import { hostLabel } from '../display'
import { shellNames } from './wire'

const shells: LocalShell[] = ['powershell', 'cmd']

export function LocalChoices({ first, choose }: {
  first?: Ref<HTMLButtonElement>
  choose: (shell: LocalShell) => void
}) {
  return <div className="pty-choices" role="group" aria-label="选择本机终端">
    {shells.map((shell, index) => <button type="button" key={shell} className="pty-choice"
      aria-label={shellNames[shell]} ref={index === 0 ? first : undefined}
      onClick={e => { if (e.detail < 2) choose(shell) }}>
      <span className={'pty-shell-icon pty-' + shell}><Terminal size={17} /></span>
      <span className="pty-choice-host"><strong>{shellNames[shell]}</strong></span>
      <span className="pty-choice-action">新建会话 <ArrowRight size={15} /></span>
    </button>)}
  </div>
}

export function Launch({ host, first, open, connect, manage }: {
  host: Peer | null
  first: Ref<HTMLButtonElement>
  open: (host: Peer) => void
  connect: () => void
  manage?: () => void
}) {
  const local = host?.id === 'local'
  return <div className="pty-launch">
    <div className="pty-start">
      <div className="pty-launch-head">
        <SquareTerminal size={27} />
        <h1>{local ? '本机终端' : 'SSH 终端'}</h1>
      </div>
      <div className="pty-start-content">
        {host?.connected
          ? local ? <LocalChoices first={first} choose={shell => open({ ...host, shell })} />
            : <div className="pty-choices">
              <button type="button" className="pty-choice" aria-label="新建会话" ref={first}
                title={'新建会话 · ' + hostLabel(host) + ' · ' + host.user}
                onClick={e => { if (e.detail < 2) open(host) }}>
                <Server size={18} />
                <span className="pty-choice-host">
                  <strong>{hostLabel(host)}</strong>
                  <code dir="ltr">{host.user}</code>
                </span>
                <span className="pty-choice-action">新建会话 <ArrowRight size={15} /></span>
              </button>
            </div>
          : <div className="pty-connect">
            <h2>主机已断开</h2>
            <p>连接服务器后，可在这里新建 SSH 会话。</p>
            <div>
              <button ref={first} className="btn primary" onClick={connect}><PlugZap size={16} />连接主机</button>
              {manage && <button className="btn" onClick={manage}>连接管理</button>}
            </div>
          </div>}
      </div>
    </div>
  </div>
}
