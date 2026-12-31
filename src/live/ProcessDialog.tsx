import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { CircleAlert, Clock3, LoaderCircle, ShieldAlert, Square } from 'lucide-react'
import { Modal } from '../ui'
import { durationLabel, memoryLabel, memoryTitle, stamp, type Detail, type Row } from './processData'
import { remaining, type ProcessCommands } from './processCommands'

function Identity({ row, uid = false }: { row: Row; uid?: boolean }) {
  return <dl className="lp-fields">
    <div><dt>进程短名</dt><dd title={row.name || '此次采样未取得进程短名'}><code dir="ltr">{row.name || '—'}</code></dd></div>
    <div><dt>用户</dt><dd title={row.user || '此次采样未取得用户'}><bdi>{row.user || '—'}</bdi>
      {uid && row.uid != null && <span className="lp-uid">UID {row.uid}</span>}
    </dd></div>
  </dl>
}

function Snapshot({ detail }: { detail: Detail }) {
  const { selected: row, records, source } = detail
  const when = stamp(detail.at)
  const mixed = records.some(item => item.name !== row.name || item.user !== row.user)
  const repeated = new Set(records.map(item => item.gpu)).size < records.length
  const windows = source?.kind === 'local'
  const unknown = [
    !row.name && '进程短名', !row.user && '用户', !row.state && '状态', row.elapsedSec == null && '运行时长',
    row.memoryMiB == null && '系统内存', !windows && row.threads == null && '线程数', row.parentPid == null && '父 PID',
    row.cpuSeconds == null && 'CPU 时间', !windows && row.uid == null && 'UID',
  ].filter(Boolean)
  return <>
    <div className="lp-sample">
      <strong>PID {row.pid}</strong>
      <span><Clock3 size={14} />采样时间
        {when ? <time dateTime={when.iso}>{when.full}</time> : '不可用'}
      </span>
    </div>
    {source && <div className="lp-host"><bdi>{source.hostLabel}</bdi>
      <span>{windows ? 'Windows' : 'Linux · SSH'}</span>
      {!!source.account && <span>登录账号 <bdi>{source.account}</bdi></span>}
    </div>}
    {!mixed && <Identity row={row} uid={!!source && !windows} />}
    {source && <dl className="lp-fields lp-facts">
      <div><dt>进程状态</dt><dd>{row.state || '—'}</dd></div>
      <div><dt>运行时长</dt><dd>{durationLabel(row.elapsedSec)}</dd></div>
      <div><dt>系统内存 · {windows ? '工作集' : '常驻'}</dt><dd>{memoryLabel(row.memoryMiB)}</dd></div>
      <div><dt>线程数</dt><dd>{row.threads ?? (windows ? '采样未提供' : '—')}</dd></div>
      <div><dt>父 PID</dt><dd>{row.parentPid ?? '—'}</dd></div>
      <div><dt>累计 CPU 时间</dt><dd>{durationLabel(row.cpuSeconds)}</dd></div>
    </dl>}
    <div className="lp-devices">
      <h3>各卡显存</h3>
      <ul aria-label="同一帧内该 PID 的全部 GPU 记录">
        {records.map(item => <li key={item.key} data-record={item.key}>
          <div>
            <b>GPU {item.gpu}</b>
            {records.length > 1 && item.key === row.key && <small>所选行</small>}
            <strong title={memoryTitle(item.usedMiB)}>{memoryLabel(item.usedMiB)}</strong>
          </div>
          {mixed && <Identity row={item} uid={!!source && !windows} />}
        </li>)}
      </ul>
    </div>
    {(mixed || repeated) && <p className="lp-note">同一 PID 有多条不同记录，已逐条列出，未合并显存。</p>}
    {source && !!unknown.length && <p className="lp-note">未取得{unknown.join('、')}。
      {!row.reason && (windows ? '进程可能已退出，或当前账号无权读取部分信息。' : '进程可能已退出、权限不足，或容器与宿主机的 PID 不一致。')}
    </p>}
    {source && records.some(item => item.usedMiB === null) && <p className="lp-note">
      {windows ? '驱动未返回部分进程的显存用量，Windows 的 WDDM 模式可能不提供此数据。' : 'GPU 驱动未返回部分进程的显存用量。'}
    </p>}
  </>
}

type Verified = Extract<ProcessCommands['review'], { phase: 'review' }>

function Countdown({ review }: { review: Verified }) {
  const [left, tick] = useState(() => remaining(review))
  useEffect(() => {
    const id = window.setInterval(() => tick(remaining(review)), 1000)
    return () => clearInterval(id)
  }, [review])
  return <span className="lp-countdown">{Math.max(0, Math.ceil(left / 1000))} 秒后失效</span>
}

function Confirmation({ detail, review, change, input }: {
  detail: Detail; review: Verified; change: (s: string) => void; input: string
}) {
  const source = detail.source!
  const { pid, name, user, devices } = review.approval
  const [badPaste, reject] = useState(false)
  const invalid = badPaste || input !== '' && input !== String(pid)
  const hint = useId()
  return <>
    <div className="lp-risk"><ShieldAlert size={18} /><p>
      {source.kind === 'local' ? 'Windows 将强制结束这个进程，操作不可撤销。' : '仅向这个进程发送 SIGTERM，请求它退出。程序可能不会立即退出。'}
      这会影响它在所有显卡上的任务，可能中断训练并丢失未保存的数据。
    </p></div>
    <dl className="lp-target">
      <div><dt>主机</dt><dd><bdi>{source.hostLabel}</bdi></dd></div>
      <div><dt>账号</dt><dd><bdi>{user}</bdi></dd></div>
      <div><dt>程序</dt><dd><code dir="ltr">{name}</code></dd></div>
      <div><dt>PID</dt><dd><strong>{pid}</strong></dd></div>
      <div><dt>涉及显卡</dt><dd>{devices.slice().sort((a, b) => a - b).map(gpu => 'GPU ' + gpu).join('、')}</dd></div>
    </dl>
    <div className="lp-challenge">
      <label><span>输入 PID <b>{pid}</b> 确认</span>
        <input className="input" inputMode="numeric" autoComplete="off" spellCheck={false} placeholder="完整 PID" maxLength={20}
          aria-invalid={invalid} aria-describedby={hint} value={input}
          onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.preventDefault() }}
          onChange={e => { reject(false); change(e.currentTarget.value) }}
          onPaste={e => {
            // Native one-line inputs silently strip line breaks. Reject the
            // whole paste before that conversion can turn it into a match.
            if (e.clipboardData.getData('text/plain') === String(pid)) return
            e.preventDefault()
            change('')
            reject(true)
          }}
          onDrop={e => e.preventDefault()} />
      </label>
      <div id={hint}>
        <span className={invalid ? 'invalid' : ''}>{invalid ? '请输入与上方一致的 PID。' : '回车不会提交。'}</span>
        <Countdown review={review} />
      </div>
    </div>
  </>
}

export function ProcessDialog({ detail, commands, close }: {
  detail: Detail; commands: ProcessCommands; close: (submitted?: boolean) => void
}) {
  const { review, cancel, prepare, submit } = commands
  const reason = commands.blocked(detail)
  const [input, change] = useState('')
  const content = useRef<HTMLDivElement>(null)
  const verifying = review?.phase === 'checking'
  const ready = review?.phase === 'review'
  useLayoutEffect(() => {
    change('')
    const body = content.current?.closest('.sv-dialog-body')
    if (body) body.scrollTop = 0
  }, [review?.phase])
  useLayoutEffect(() => {
    const dialog = content.current?.closest('dialog')
    if (dialog && (!dialog.contains(document.activeElement) || document.activeElement?.matches(':disabled'))) {
      dialog.querySelector<HTMLButtonElement>('.sv-dialog-head button')?.focus({ preventScroll: true })
    }
  }, [review?.phase, reason])
  useLayoutEffect(() => {
    if (!ready) return
    const body = content.current?.closest('.sv-dialog-body')
    const challenge = content.current?.querySelector('.lp-challenge')
    if (!body || !challenge) return
    const observer = new ResizeObserver(() => {
      if (!challenge.contains(document.activeElement)) return
      const viewport = body.getBoundingClientRect()
      const field = challenge.getBoundingClientRect()
      if (field.top < viewport.top) body.scrollTop += field.top - viewport.top - 4
      else if (field.bottom > viewport.bottom) body.scrollTop += field.bottom - viewport.bottom + 4
    })
    observer.observe(body)
    observer.observe(challenge)
    return () => observer.disconnect()
  }, [ready])
  return <Modal title={ready ? '确认结束进程' : '进程采样快照'} width={detail.source ? 554 : 510}
    className={'lp-dialog' + (ready ? ' lp-confirm' : '')} onClose={() => close()}
    footer={detail.source && (ready ? <>
      <button className="btn" type="button" onClick={cancel}>取消</button>
      <button className="btn danger" type="button" disabled={!!reason || input !== String(detail.selected.pid)}
        title="核对完成后单击，或聚焦此按钮再按空格"
        onKeyDown={e => { if (e.key === 'Enter' || e.repeat || e.nativeEvent.isComposing || e.keyCode === 229) e.preventDefault() }}
        onClick={e => {
          if (e.detail <= 1 && submit(detail, input)) close(true)
        }}>确认结束进程</button>
    </> : <>
      <button type="button" className="btn lp-prepare sv-push" disabled={!!reason || verifying} title={reason || '先核验身份，再输入 PID 确认'}
        onClick={() => void prepare(detail)}>
        {verifying ? <LoaderCircle className="sv-spin" size={15} /> : <Square size={13} />}
        {verifying ? '正在核验…' : review?.phase === 'failed' && !reason ? '重新核验' : '结束进程'}
      </button>
      <button type="button" className="btn" onClick={() => close()}>{verifying ? '取消核验' : '完成'}</button>
    </>)}>
    <div ref={content} className="lp-detail">
      {ready ? <Confirmation detail={detail} review={review} input={input} change={change} /> : <>
        {review?.phase === 'failed' && <p className="lp-caution" role="alert"><CircleAlert size={16}/>{review.reason}</p>}
        <Snapshot detail={detail} />
        {detail.source && <p className="lp-note" role="status">
          {reason || (verifying ? '正在核对当前进程身份，尚未发送结束请求。' : '结束前将核验进程身份，并要求输入 PID 确认。')}
        </p>}
      </>}
    </div>
  </Modal>
}
