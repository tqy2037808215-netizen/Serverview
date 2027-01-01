import { useId, useLayoutEffect, useRef, useState } from 'react'
import { CircleAlert, Fingerprint, KeyRound, LoaderCircle, LockKeyhole, ShieldCheck, Trash2 } from 'lucide-react'
import { Modal } from '../ui'
import { nameIssue } from './hostNames'
import './hostbook.css'

export type HostProfile = {
  id: string
  name: string
  address: string
  user: string
  port: number
  keyMode: boolean
  /** Older books may carry this field. Sampling belongs to the workspace. */
  details?: boolean
  fingerprint?: string
  /** A workspace override follows exactly one unmodified OpenSSH entry. */
  sourceAlias?:string
  sourceRef?:string
}

type Props = {
  profile?: HostProfile
  onSave: (h: HostProfile) => Promise<void>
  onRemove?: (h: HostProfile) => Promise<void>
  onClose: () => void
}
type Field = 'name' | 'address' | 'port' | 'user'
type Draft = Record<Field, string> & Pick<HostProfile, 'keyMode'>
const blank: HostProfile = {
  id: '', name: '', address: '', user: '', port: 22, keyMode: false,
}

/** Whitelist profile fields. No picker tokens, secret fields or other
 * connection properties from a caller's object cross the save boundary. */
export function profileFields(h: HostProfile): HostProfile {
  const { id, name, address, user, port, keyMode, fingerprint } = h
  return { id, name, address, user, port, keyMode: !!keyMode, ...(fingerprint ? { fingerprint } : {}), ...sourceFields(h) }
}

function sourceFields(h:HostProfile){
  return h.sourceAlias&&h.sourceRef?{sourceAlias:h.sourceAlias,sourceRef:h.sourceRef}:{}
}

export function hostAddress(value: string) {
  const input = value.trim()
  if (!input || input.length > 253 || /[\s\p{C}\p{Default_Ignorable_Code_Point}]/u.test(input)) return ''
  if (input.includes(':')) {
    const raw = input.startsWith('[') && input.endsWith(']') ? input.slice(1, -1) : input
    if (!/^[a-f0-9:.]+$/i.test(raw)) return ''
    // Parse only. No address resolution or network request is involved.
    try { return new URL('http://[' + raw + ']/').hostname.slice(1, -1) } catch { return '' }
  }
  const parts = input.split('.')
  if (/^[0-9.]+$/.test(input)) {
    return parts.length === 4 && parts.every(p => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255) ? input : ''
  }
  // A terminal dot explicitly requests an absolute DNS name. Keep it.
  const labels = input.endsWith('.') ? parts.slice(0, -1) : parts
  return labels.every(p => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(p)) ? input.toLowerCase() : ''
}
const validLogin = (value: string) => /^[A-Za-z_][A-Za-z0-9_.-]{0,62}$/.test(value)

// Parse only a literal login endpoint. Shell commands, URLs, embedded
// passwords, options and malformed ports are not connection fields.
export function pastedEndpoint(value: string) {
  if (value.length > 360 || /[\r\n\p{C}]/u.test(value)) return
  const match = /^(?:([^@:\s]+)@)?(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]{1,5}))?$/i.exec(value.trim())
  if (!match) return
  const [, user, name, rawPort] = match
  if ((!user && !rawPort) || (user && !validLogin(user))) return
  const address = hostAddress(name)
  const port = rawPort ? Number(rawPort) : undefined
  if (!address || (port !== undefined && (port < 1 || port > 65535))) return
  return { address, user, port }
}

export function validateProfile(values: Draft, base: HostProfile = blank) {
  const name = values.name.trim()
  const user = values.user.trim()
  const port = /^\d{1,5}$/.test(values.port.trim()) ? Number(values.port) : 0
  const normalized = hostAddress(values.address)
  const sameAddress = !!normalized && normalized === hostAddress(base.address)
  // Native pinning checks the literal address, even for identical IPv6
  // representations. Keep the live peer's spelling when the host is the same.
  const address = sameAddress ? base.address.trim().replace(/^\[|\]$/g, '') : normalized
  const same = sameAddress && user === base.user && port === base.port
  const errors: Partial<Record<Field, string>> = {}
  const problem = nameIssue(values.name)
  if (problem) errors.name = problem
  if (!address) errors.address = '只填写主机名或 IP 地址，不含协议、端口或路径。'
  if (!port || port > 65535) errors.port = '请输入 1–65535 之间的整数。'
  if (!validLogin(user)) {
    errors.user = '用户名以字母或下划线开头，最多 63 位，可包含数字、点和连字符。'
  }
  const candidate: HostProfile = {
    id: base.id, name, address, user, port, keyMode: values.keyMode, ...sourceFields(base),
    ...(same && base.fingerprint ? { fingerprint: base.fingerprint } : {}),
  }
  return { errors, candidate, same }
}

function Editor({ profile, onSave, onRemove, onClose }: Props) {
  const [base] = useState(() => profileFields(profile ?? blank))
  const [draft, setDraft] = useState<Draft>(() => ({
    name: base.name, address: base.address, user: base.user, port: String(base.port),
    keyMode: base.keyMode,
  }))
  const [removing, setRemoving] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<{ message: string }>()
  const formId = useId()
  const form = useRef<HTMLFormElement>(null)
  const confirmation = useRef<HTMLDivElement>(null)
  const warning = useRef<HTMLParagraphElement>(null)
  const secondary = useRef<HTMLButtonElement>(null)
  const removeButton = useRef<HTMLButtonElement>(null)
  const editScroll = useRef<number | null>(null)
  const pending = useRef(false)
  const { errors, candidate, same } = validateProfile(draft, base)
  const changed = !!profile && !same
  const known = same && !!base.fingerprint
  const canDelete = !!base.id && !!onRemove
  const identity = base.user + '@' + (base.address.includes(':') && !base.address.startsWith('[')
    ? '[' + base.address + ']' : base.address) + ':' + base.port

  useLayoutEffect(() => {
    if (removing) {
      const viewport = confirmation.current?.parentElement
      if (viewport) viewport.scrollTop = 0
      secondary.current?.focus({ preventScroll: true })
    } else if (editScroll.current !== null) {
      const viewport = form.current?.parentElement
      if (viewport) viewport.scrollTop = editScroll.current
      editScroll.current = null
      removeButton.current?.focus({ preventScroll: true })
    }
  }, [removing])
  useLayoutEffect(() => {
    if (!failure) return
    warning.current?.focus({ preventScroll: true })
    warning.current?.scrollIntoView({ block: 'nearest' })
  }, [failure])
  useLayoutEffect(() => {
    const editor = form.current
    const viewport = editor?.parentElement
    if (!editor || !viewport) return
    const observer = new ResizeObserver(() => {
      const active = document.activeElement
      if (active && editor.contains(active)) active.scrollIntoView({ block: 'nearest' })
    })
    observer.observe(viewport)
    observer.observe(editor)
    return () => observer.disconnect()
  }, [removing])

  function change(patch: Partial<Draft>) {
    if (pending.current) return
    setFailure(undefined)
    setDraft(old => ({ ...old, ...patch }))
  }
  function close() {
    if (pending.current) return
    if (!removing) { onClose(); return }
    setRemoving(false)
    setFailure(undefined)
  }
  async function commit(remove: boolean) {
    if (pending.current || remove !== removing || (remove && !canDelete)) return
    if (!remove) {
      setSubmitted(true)
      for (const name of ['name', 'address', 'port', 'user'] as const) {
        if (!errors[name]) continue
        const field = form.current?.elements.namedItem(name)
        if (field instanceof HTMLInputElement) field.focus()
        return
      }
    }
    if (profile && JSON.stringify(profileFields(profile)) !== JSON.stringify(base)) {
      setFailure({ message: '主机资料已经变化，请关闭窗口后重新核对。' })
      return
    }
    pending.current = true
    setBusy(true)
    setFailure(undefined)
    try {
      if (remove) await onRemove?.(profileFields(base))
      else await onSave(candidate)
      // The parent owns navigation and success feedback.
    } catch (error) {
      setFailure({ message: error instanceof Error && error.message ? error.message.slice(0, 320) : '操作未完成，请重试。' })
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  function field(key: Field, title: string, placeholder: string) {
    const issue = submitted && errors[key]
    const id = formId + '-' + key
    return <label className={'hb-field hb-' + key} htmlFor={id}>
      <span>{title}</span>
      <input className="input" id={id} name={key} aria-label={title} type="text"
        data-autofocus={key === 'name' || undefined} value={draft[key]} onChange={e => change({ [key]: e.currentTarget.value })}
        maxLength={256}
        spellCheck={false} autoComplete="off" autoCorrect="off" autoCapitalize="none"
        inputMode={key === 'port' ? 'numeric' : 'text'} placeholder={placeholder}
        aria-invalid={!!issue} aria-describedby={issue ? id + '-error' : undefined} />
      {issue && <small id={id + '-error'}>{issue}</small>}
    </label>
  }

  const title = removing ? (base.sourceAlias?'移除应用内配置？':'删除已保存的主机？') : base.id||base.sourceAlias ? '编辑主机' : profile ? '保存主机' : '添加主机'
  return <Modal title={title} width={528} className={'hb-dialog' + (busy ? ' is-busy' : '')} onClose={close}
    footer={<>
      {!removing && changed && base.fingerprint && <span className="hb-recheck">
        <Fingerprint size={15} />保存后需重新核对主机指纹
      </span>}
      {!removing && canDelete && <button ref={removeButton} className="btn ghost hb-remove" type="button"
        disabled={busy} onClick={() => {
          editScroll.current = form.current?.parentElement?.scrollTop ?? 0
          setFailure(undefined)
          setRemoving(true)
        }}>
        <Trash2 size={15} />{base.sourceAlias?'移除配置':'删除主机'}
      </button>}
      <button ref={secondary} type="button" className="btn" disabled={busy} onClick={close}>
        {removing ? '返回编辑' : '取消'}
      </button>
      {removing
        ? <button key="remove" type="button" className="btn danger" disabled={busy} onClick={() => void commit(true)}>
          {busy ? <><LoaderCircle size={15} className="hb-spin" />正在删除</> : '确认删除'}</button>
        : <button key="save" type="submit" form={formId} className="btn primary" disabled={busy}>
          {busy ? <><LoaderCircle size={15} className="hb-spin" />正在保存</> : base.id||base.sourceAlias ? '保存更改' : '保存主机'}</button>}
    </>}>
    {removing ? <div className="hb-confirm" ref={confirmation}>
      <div><strong>{base.name}</strong><code dir="ltr">{identity}</code></div>
      {base.sourceAlias&&<p>若原 SSH 别名依然存在，今后将使用本机 SSH 配置。已连接的会话不受影响。</p>}
      <p>将从此 Windows 账号的主机列表中移除这条记录{base.fingerprint && '及已保存的指纹'}。服务器和 SSH 配置不会改变。</p>
    </div> : <form id={formId} ref={form} noValidate autoComplete="off" aria-busy={busy}
      onKeyDown={e => { if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) e.preventDefault() }}
      onSubmit={e => { e.preventDefault(); void commit(false) }}>
      <fieldset className="hb-fields" disabled={busy}>
        {field('name', '主机名称', '例如 GPU 训练机')}
        <div className="hb-pair hb-endpoint">
          {field('address', '主机地址', '主机名或 IP 地址')}
          {field('port', '端口', '22')}
        </div>
        <div className="hb-pair">
          {field('user', '用户名', 'Linux 登录账号')}
          <div className="hb-field hb-method" role="group" aria-label="认证方式">
            <span>认证方式</span>
            <div>
              <button type="button" aria-pressed={!draft.keyMode} onClick={() => change({ keyMode: false })}><LockKeyhole size={15} />密码</button>
              <button type="button" aria-pressed={draft.keyMode} onClick={() => change({ keyMode: true })}><KeyRound size={15} />密钥</button>
            </div>
          </div>
        </div>
        <div className={'hb-pin' + (changed ? ' is-changed' : known ? ' is-known' : '')} role="status">
          <Fingerprint size={17} />
          <div>{changed ? (base.id && base.fingerprint ? '连接身份已变化。保存后会移除原指纹，下次连接时需重新核对。' : '连接身份已变化，下次连接需核对主机指纹。')
            : known ? <><span>保留已确认的主机指纹</span><code dir="ltr">{base.fingerprint}</code></>
              : '首次连接时核对主机指纹。保存资料不会发起连接。'}</div>
        </div>
        <div className="hb-protection">
          <ShieldCheck size={16} />
          {base.sourceAlias?<p>仅保存在 Serverview，不修改本机 SSH 配置。<br/>当前会话不变。下次连接使用新配置{draft.keyMode?'，需重新选择密钥':''}。</p>:
            <p>主机资料和指纹由当前 Windows 账号通过 DPAPI 加密。<br />不保存密码、私钥或私钥路径，不修改 SSH 配置。</p>}
        </div>
      </fieldset>
    </form>}
    {failure && <p className="hb-failure" role="alert" tabIndex={-1} ref={warning}><CircleAlert size={16} />{failure.message}</p>}
  </Modal>
}

export function ProfileEditor(props: Props) {
  return <Editor key={props.profile ? 'host:' + props.profile.id : 'new'} {...props} />
}
