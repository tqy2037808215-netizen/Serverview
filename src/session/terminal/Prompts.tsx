import { useLayoutEffect, useRef, useState } from 'react'
import { AlertTriangle, Plus, SquareTerminal } from 'lucide-react'
import { Modal } from '../../ui'
import type { Peer } from '../types'
import { hostLabel } from '../display'
import type { Desk, PasteReview, Session } from './session'
import { available, canRestart, endpoint, normalizePaste, quotePath, terminalName, validTabName } from './wire'

export type Prompt =
  | { kind: 'insert'; host: Peer; path: string }
  | { kind: 'paste'; session: Session; review: PasteReview; epoch: number | null }
  | { kind: 'close' | 'disconnect'; session: Session; whole?: boolean }
  | { kind: 'reconnect'; session: Session }
  | { kind: 'rename'; session: Session; name: string }

type Props = {
  value: Prompt
  desk: Desk
  hosts: Peer[]
  reviewVersion: number
  canConfirm: () => boolean
  onManage: () => void
  create: (host: Peer) => Session | undefined
  close: () => void
  finish: (session: Session, message: string) => void
}

export function PromptView({ value, desk, hosts, reviewVersion, canConfirm, onManage, create, close, finish }: Props) {
  const openedAt = useRef(reviewVersion)
  const [pasteGeneration, setPasteGeneration] = useState(reviewVersion)
  const [name, setName] = useState(value.kind === 'rename' ? value.name : '')
  const [input, setInput] = useState(value.kind === 'paste' ? value.review.text : '')
  const [epoch, setEpoch] = useState<number | null>(value.kind === 'paste' ? value.epoch : null)
  const [error, setError] = useState('')
  const [delivery, setDelivery] = useState<PasteReview['state']>(value.kind === 'paste' ? value.review.state : 'draft')
  const busy = delivery === 'sending'
  const submitted = delivery !== 'draft'
  const completed = submitted && !busy
  const lock = useRef(false)
  const visible = useRef(true)
  useLayoutEffect(() => {
    visible.current = true
    return () => { visible.current = false }
  }, [])
  useLayoutEffect(() => {
    if (value.kind !== 'insert' || openedAt.current === reviewVersion || submitted) return
    openedAt.current = reviewVersion
    setEpoch(null)
    setError('窗口曾隐藏，请重新核对目标会话和光标位置。')
  }, [reviewVersion, value.kind, submitted])
  const choices = value.kind === 'insert' ? desk.sessions.filter(s => s.host.id === value.host.id && available(s.host, hosts)) : []
  const [chosen, setChosen] = useState(() =>
    choices.find(s => s === desk.selected && s.live)?.id ?? choices.find(s => s.live)?.id ?? '')
  const dismiss = () => {
    if (lock.current) return
    if (value.kind === 'paste' && value.session.review === value.review) value.session.review = undefined
    close()
  }
  const cancel = <button className="btn" disabled={busy} data-autofocus onClick={dismiss}>{completed ? '知道了' : '取消'}</button>
  const result = busy ? <p role="status">已提交，正在等待终端回执。请勿重复发送。</p>
    : delivery === 'unknown' ? <p className="term-error" role="alert">发送结果未知，内容可能已送达。请先核对原会话，不会自动重发。</p>
      : delivery === 'sent' ? <p role="status">{value.kind === 'insert' ? '已粘贴路径，未发送回车。' : '终端已确认收到粘贴内容。'}</p> : null

  async function send(session: Session, data: string, expected: number) {
    if (lock.current || submitted || !visible.current || !canConfirm() || openedAt.current !== reviewVersion) return
    let receipt: Promise<boolean>
    try {
      if (session !== desk.selected || !desk.tabOf(session) || !available(session.host, hosts) || !session.ready) throw new Error('目标会话已不可用。')
      if (session.wire.epoch !== expected) throw new Error('会话内容已变化，请返回终端重新核对光标位置。')
      if (session.wire.busy || session.pendingOutput) throw new Error('会话仍在处理输入或输出。内容尚未发送，请稍后核对。')
      if (value.kind === 'insert') {
        const reason = session.insertionIssue()
        if (reason) throw new Error(reason)
        if (session.finding) session.hideSearch()
      }
      lock.current = true
      receipt = session.paste(data)
    } catch (reason) {
      if (!visible.current) return
      lock.current = false
      setEpoch(null)
      setError(reason instanceof Error ? reason.message : '无法发送，请核对会话。')
      return
    }
    // write() advances the epoch itself. After submission, only the receipt
    // can settle this preview. Output, hiding and late exits never re-arm it.
    setDelivery('sending')
    if (value.kind === 'paste') value.review.state = 'sending'
    setError('')
    const accepted = await receipt.catch(() => false)
    const state = accepted ? 'sent' : 'unknown'
    if (value.kind === 'paste') {
      value.review.state = state
      if (accepted) value.review.text = ''
    }
    if (!visible.current) {
      if (desk.tabOf(session)) desk.changed()
      return
    }
    lock.current = false
    if (accepted && canConfirm()) {
      if (value.kind === 'paste') session.review = undefined
      finish(session, value.kind === 'insert' ? '已粘贴路径，未发送回车' : '已发送粘贴内容')
    } else setDelivery(state)
  }

  if (value.kind === 'insert') {
    const selected = choices.find(s => s.id === chosen)
    let quoted = '', issue = ''
    try { quoted = quotePath(value.path) } catch { issue = '该路径含有控制字符或格式不安全，无法粘贴。' }
    if (!available(value.host, hosts)) issue = '目标已断开或身份已变化，请重新选择会话。'
    return <Modal title="插入路径到终端" onClose={dismiss} width={550} className="pty-session-dialog"
      footer={<>{cancel}
        {!completed && (!submitted && !choices.some(s => s.live) && !choices.some(s => ['opening', 'initial'].includes(s.wire.phase))
          ? <button className="btn primary" disabled={!!issue || busy} onClick={() => {
            const fresh = create(value.host)
            if (fresh) { setChosen(fresh.id); setEpoch(null); setError('') }
          }}><Plus size={16} />新建会话</button>
          : <button className="btn primary" disabled={busy || !selected?.live || !!issue || epoch === null}
            onClick={() => { if (selected && epoch !== null) void send(selected, quoted, epoch) }}>
            <SquareTerminal size={15} />{busy ? '等待回执…' : '确认粘贴'}</button>)}
      </>}>
      <div className="pty-confirm">
        <strong>{hostLabel(value.host)} · {endpoint(value.host)}</strong>
        <div className="pty-targets">
          {choices.map(s => <label key={s.id} aria-disabled={!s.live || submitted}>
            <input type="radio" name="pty-target" checked={s.id === chosen} disabled={!s.live || submitted}
              onChange={() => { desk.select(s); setChosen(s.id); setEpoch(null); setError('') }} />
            <SquareTerminal size={15} />
            <span>{desk.tabOf(s)?.name || hostLabel(s.host)} · {s.serial}</span>
            <small>{s.live ? s === desk.selected ? '当前会话' : '已连接' :
              s.wire.phase === 'closed' ? '已断开' : '处理中'}</small>
          </label>)}
        </div>
        {!submitted && !choices.some(s => s.live) && <p>请先新建同主机的会话。连接后仍需确认，路径不会自动发送。</p>}
        {quoted && <div><p>按 Bash 参数粘贴，不附加空格或回车。</p><code dir="ltr">{quoted}</code></div>}
        {selected?.live && !completed && <label className="pty-consent">
          <input type="checkbox" disabled={submitted} checked={epoch !== null}
            onChange={e => { setEpoch(e.target.checked ? selected.wire.epoch : null); setError('') }} />
          <span>我确认光标在 Bash 参数边界，未进入引号、密码输入或其他程序。</span>
        </label>}
        {result || ((issue || error) && <p className="term-error" role="alert">{issue || error}</p>)}
      </div>
    </Modal>
  }

  const s = value.session
  const tab = desk.tabOf(s)
  if (value.kind === 'paste') {
    let problem = ''
    const stale = !submitted && (pasteGeneration !== reviewVersion || s.wire.epoch !== epoch)
    if (!submitted) {
      try { normalizePaste(input) } catch (e) { problem = e instanceof Error ? e.message : '内容不安全' }
      if (!s.live) problem = '会话不可输入。内容尚未发送，可选中文字复制草稿。'
      else if (stale) problem = '窗口或会话已变化，内容尚未发送。请重新核对原会话和草稿。'
      else if (!s.terminal.modes.bracketedPasteMode && /[\t\n]/.test(input)) {
        problem = '此会话没有启用括号粘贴。换行或制表符可能直接触发操作，请改为单行纯文本。'
      }
    }
    const lines = input.split('\n').length
    return <Modal title="预览多行粘贴" onClose={dismiss} width={590} className="pty-session-dialog"
      footer={<>{cancel}
        {stale && s.live && <button className="btn" onClick={() => {
          if (!canConfirm() || s !== desk.selected || !s.ready || value.review.state !== 'draft') return
          openedAt.current = reviewVersion
          setEpoch(s.wire.epoch)
          setError('')
          setPasteGeneration(reviewVersion)
        }}>重新核对</button>}
        {!completed && <button className="btn primary" disabled={busy || !!problem || epoch === null}
          onClick={() => { if (epoch !== null) void send(s, input, epoch) }}>{busy ? '等待回执…' : '确认粘贴'}</button>}</>}>
      <div className="pty-confirm">
        <strong>{hostLabel(s.host)} · {s.serial} · {endpoint(s.host)}</strong>
        {delivery !== 'sent' && <textarea className="input" aria-label="待粘贴内容" spellCheck={false} autoComplete="off"
          rows={Math.max(3, Math.min(lines, 8))} readOnly={submitted} value={input} onChange={e => {
            value.review.text = e.target.value
            setInput(e.target.value)
            setError('')
          }} />}
        {!submitted && <p>共 {lines} 行{input.endsWith('\n') && '，末尾含换行'}。请确认当前程序会按预期处理这些内容。</p>}
        {result || ((error || problem) && <p className="term-error" role="alert">{error || problem}</p>)}
      </div>
    </Modal>
  }
  if (value.kind === 'rename') return <Modal title="重命名终端标签" onClose={dismiss} width={420}
    footer={<><button className="btn" onClick={dismiss}>取消</button><button className="btn primary" type="submit"
      form="pty-rename" disabled={!validTabName(name)}>保存</button></>}>
    <form id="pty-rename" onSubmit={e => {
      e.preventDefault()
      if (!tab || !validTabName(name)) return
      tab.name = name.trim()
      desk.changed()
      close()
    }}>
      <input className="input" aria-label="标签名称" value={name} onChange={e => setName(e.target.value)}
        maxLength={36} data-autofocus autoComplete="off" onFocus={e => e.currentTarget.select()} />
      {!validTabName(name) && <p className="term-error" role="alert">请填写 1–36 个字符的可见名称，避免不可见标记。</p>}
    </form>
  </Modal>
  const reconnect = value.kind === 'reconnect', disconnect = value.kind === 'disconnect'
  const local = s.host.id === 'local'
  const restartable = reconnect && canRestart(s.host, hosts[0] ?? null)
  const affected = value.kind === 'close' && value.whole && tab ? tab.panes : [s]
  const title = reconnect ? local ? '重新打开' + terminalName(s.host) + '？' : '重新连接终端？'
    : disconnect ? local ? '结束本机会话？' : '断开 SSH 会话？'
      : affected.length > 1 ? '关闭标签内的所有会话？' : '关闭终端会话？'
  const action = reconnect ? restartable ? local ? '新建会话' : '新建连接' : '打开连接管理'
    : disconnect ? local ? '确认结束' : '确认断开' : '确认关闭'
  return <Modal className="pty-session-dialog" title={title} onClose={dismiss} width={470}
    footer={<>{cancel}<button className={reconnect ? 'btn primary' : 'btn danger'} onClick={() => {
      if (!canConfirm() || !visible.current || !tab || desk.tabOf(s) !== tab) return
      if (reconnect) {
        if (!restartable) { close(); onManage(); return }
        if (!create(s.host)) { setError('无法新建终端，请检查连接或关闭空闲会话。'); return }
      } else if (disconnect) s.wire.confirmClose()
      else desk.remove(s, !!value.whole)
      close()
    }}>{action}</button></>}>
    <div className="pty-confirm">
      <strong>{hostLabel(s.host)} · {affected.map(entry => '#' + entry.serial).join('、')} · {endpoint(s.host)}</strong>
      {affected.some(entry => entry.wire.phase === 'unconfirmed') &&
        <p role="status">上次关闭未确认。只会重试尚未退出的会话，不会重发输入。</p>}
      {value.kind === 'close' && affected.some(entry => entry.review && entry.review.state !== 'sent') &&
        <p className="term-error">关闭后还会丢弃这些会话的粘贴预览。</p>}
      {!reconnect && affected.some(entry => entry.wire.phase !== 'closed') &&
        <div className="pty-caution"><AlertTriangle size={16} />
          {local ? '此操作会结束所列本机会话及其启动的子进程。' : '断开 SSH 可能中断尚未脱离终端的进程。'}
        </div>}
      {restartable && !local && <>
        <p>请核对当前主机的账号、地址、端口和指纹。</p>
        <code dir="ltr">{s.host.fingerprint}</code>
      </>}
      <p>{reconnect ? restartable ? '将打开全新的会话，原回看保留在旧标签中。不会重放命令。' :
        '原连接已失效或无法验证，请在连接管理中重新连接后新建会话。' :
        disconnect ? '结束后保留当前回看，未确认的输入不会自动重发。' : '关闭后将清除所列会话的回看记录，无法恢复。'}</p>
      {error && <p className="term-error" role="alert">{error}</p>}
    </div>
  </Modal>
}
