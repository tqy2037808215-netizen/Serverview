import { hostLabel } from '../display'
import type { LocalShell, Peer, PTYAPI, PTYEvent } from '../types'

type Phase = 'initial' | 'opening' | 'live' | 'closing' | 'unconfirmed' | 'closed'
type Size = { cols: number; rows: number }
const encoder = new TextEncoder()
const packetLimit = 64 * 1024
const backlogLimit = packetLimit * 4
type Packet = { bytes: Uint8Array; resolve: (accepted: boolean) => void }

// Newer WebView2 runtimes transcode directly from byte arrays. Retain the
// string path for older installed runtimes and the same inbound size cap.
const byteArrays = Uint8Array as typeof Uint8Array & { fromBase64?: (value: string) => Uint8Array }
function encode64(bytes: Uint8Array) {
  const data = bytes as Uint8Array & { toBase64?: () => string }
  if (data.toBase64) return data.toBase64()
  let binary = ''
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  }
  return btoa(binary)
}

function decode64(value: string) {
  if (typeof value !== 'string' || value.length > 4 * 1024 * 1024) throw new Error('终端响应过大')
  if (byteArrays.fromBase64) return byteArrays.fromBase64(value)
  const data = atob(value)
  const bytes = new Uint8Array(data.length)
  for (let i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i)
  return bytes
}

export function quotePath(path: string) {
  if (!path.startsWith('/') || /[\p{C}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u.test(path) ||
      encoder.encode(path).length > 4095) throw new Error('路径须为安全的 Linux 绝对路径，不能包含控制字符。')
  return "'" + path.replaceAll("'", "'\\''") + "'"
}

// This also guards text insertion paths that do not generate a paste event
// (e.g. an IME committing a multi-line suggestion). Preserve legitimate
// composing characters and emoji joiners, reject invisible direction changes.
export function needsInputReview(text: string) {
  return /[\p{Cc}\p{Cs}\p{Bidi_Control}\u200b\u2028\u2029\u2060\ufeff]/u.test(text)
}

export function normalizePaste(value: string) {
  const plain = value.replace(/\r\n?|\u2028|\u2029/g, '\n')
  if (!plain) throw new Error('没有可粘贴的内容。')
  if (plain.length > 65500 || encoder.encode(plain).length > 65500) throw new Error('内容过长，请分段粘贴。')
  if (needsInputReview(plain.replace(/[\t\n]/g, ''))) {
    throw new Error('内容含有控制字符，已阻止粘贴。')
  }
  return plain
}

export function pasteBytes(text: string, bracketed: boolean) {
  const safe = normalizePaste(text)
  if (!bracketed && /[\t\n]/.test(safe)) {
    throw new Error('目标未启用括号粘贴，换行或制表符可能直接触发操作。请改为单行纯文本。')
  }
  return encoder.encode(bracketed ? '\x1b[200~' + safe.replaceAll('\n', '\r') + '\x1b[201~' : safe)
}

export function endpoint(h: Peer) {
  if (h.id === 'local') return terminalName(h)
  const address = h.address.includes(':') ? '[' + h.address + ']' : h.address
  return h.user + '@' + address + (h.port === 22 ? '' : ':' + h.port)
}

export const shellNames: Record<LocalShell, string> = { powershell: 'PowerShell', cmd: '命令提示符' }

const localStates: Record<Phase, string> = {
  initial: '准备中', opening: '启动中', live: '运行中', closing: '正在关闭', unconfirmed: '关闭未确认', closed: '已结束',
}
const remoteStates: Record<Phase, string> = {
  initial: '准备中', opening: '连接中', live: '已连接', closing: '正在关闭', unconfirmed: '关闭未确认', closed: '已断开',
}
export function terminalStatus(host: Peer, phase: Phase) {
  return (host.id === 'local' ? localStates : remoteStates)[phase]
}

function isLocalShell(peer: Peer) {
  return peer.id === 'local' && !peer.address && !peer.user && peer.port === 0 && !peer.fingerprint &&
    (peer.shell === 'powershell' || peer.shell === 'cmd')
}

export function terminalName(peer: Peer) {
  if (peer.id !== 'local') return hostLabel(peer)
  return peer.shell ? shellNames[peer.shell] : '本机终端'
}

export function validTabName(name: string) {
  return name.trim().length <= 36 && /[^\s\p{M}]/u.test(name) &&
    !/[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u.test(name)
}

export function available(host: Peer, hosts: Peer[]) {
  return hosts.some(h => h.id === host.id && h.address === host.address && h.port === host.port &&
    h.user === host.user && h.fingerprint === host.fingerprint && h.connected &&
    (h.id !== 'local' || !h.shell || !host.shell || h.shell === host.shell))
}

/** A PTY belongs to exactly this host and shell. File-service state and any
 * incidental properties on a parent connection are not part of the session. */
export function sessionPeer(peer: Peer): Peer {
  const { id, name, address, port, user, home, connected, fingerprint, railIndex, showNumber, previousAlias } = peer
  return { id, name, address, port, user, home, connected, fingerprint, railIndex, showNumber, previousAlias,
    ...(id === 'local' && peer.shell && { shell: peer.shell }) }
}

// Restart only the shell, never adopt another connection with the same
// endpoint. A new host ID gets its own workspace and its own confirmation.
export function canRestart(original: Peer, current: Peer | null) {
  if (!current || !available(original, [current])) return false
  return original.id === 'local' ? isLocalShell(original)
    : !!original.fingerprint?.trim()
}

function sameSize(a: Size | null, b: Size) {
  return a?.cols === b.cols && a.rows === b.rows
}

/** One object owns exactly one remote PTY. A disconnected wire can never be
 * opened again. This prevents stale acknowledgements and pending keystrokes
 * from reaching a replacement with the same host or tab label. */
export class Wire {
  readonly id: string
  readonly host: Peer
  phase: Phase = 'initial'
  reason = ''
  epoch = 0
  private api: PTYAPI
  private unsubscribe?: () => void
  private output: (bytes: Uint8Array) => void
  private changed: () => void
  private pending: Packet[] = []
  private inFlight: Packet[] = []
  private outstanding = 0
  private desired: Size | null = null
  private applied: Size | null = null
  private resizing = false
  private closeAttempt = 0
  private closeTimer?: ReturnType<typeof setTimeout>
  private closeIssue = ''
  private stopOutput = false
  private disposed = false

  constructor(api: PTYAPI, host: Peer, output: (bytes: Uint8Array) => void, changed: () => void, id: string = crypto.randomUUID()) {
    this.api = api
    this.id = id
    this.host = sessionPeer(host)
    this.output = output
    this.changed = changed
  }

  get busy() { return this.outstanding > 0 }
  get warning() { return this.closeIssue || this.reason }

  private move(phase: Phase) {
    this.phase = phase
    this.epoch++
    if (!this.disposed) this.changed()
  }

  private receive(event: PTYEvent) {
    if (event.host !== this.host.id || event.session !== this.id || this.phase === 'closed') return
    if (event.type === 'closed') {
      if (event.error && !this.reason && this.phase !== 'closing' && this.phase !== 'unconfirmed') {
        this.reason = this.host.id === 'local' ? '本机会话异常中断' : 'SSH 会话异常中断'
      }
      this.finish()
      return
    }
    // Keep the final output while the shell is shutting down. A rejected
    // close leaves a real shell behind, so it can still produce output.
    if (this.disposed || this.stopOutput) return
    try {
      const bytes = decode64(event.data)
      this.epoch++
      this.output(bytes)
    } catch { this.stopReceiving('终端输出格式异常，已停止接收。') }
  }

  stopReceiving(reason: string) {
    this.stopOutput = true
    if (this.phase === 'closing' || this.phase === 'unconfirmed') {
      this.reason = reason
      this.changed()
    } else this.close(reason)
  }

  async open(size: Size) {
    if (this.phase !== 'initial' || this.disposed) return
    if (!this.host.connected) {
      this.reason = '主机已断开，请先重新连接。'
      this.finish()
      return
    }
    const local = this.host.id === 'local'
    if (local && !isLocalShell(this.host)) {
      this.reason = '请选择有效的本机终端。'
      this.finish()
      return
    }
    this.desired = this.applied = size
    this.move('opening')
    let requested = false
    try {
      // Output and exit are both permitted before the open acknowledgement.
      this.unsubscribe = this.api.events(e => this.receive(e))
      requested = true
      if (local) await this.api.open(this.host.id, this.id, size.cols, size.rows, this.host.shell)
      else await this.api.open(this.host.id, this.id, size.cols, size.rows)
      this.opened()
    } catch (error) {
      // Only surface known messages. Never echo raw console or SSH output
      // in status labels, including failures that include a path or account.
      if (local && error instanceof Error && [
        '当前 Windows 不支持本机终端，请使用 Windows 10 1809 或更高版本。',
        '无法使用本机用户目录，请检查当前账户。',
        '窗口状态已变化，请重新选择本机终端。',
      ].includes(error.message)) this.reason = error.message
      await this.openFailed(requested)
    }
  }

  private async openFailed(requested: boolean) {
    if (this.phase === 'closed') return
    if (!this.reason) this.reason = this.host.id === 'local'
      ? '无法打开' + terminalName(this.host) + '，请检查系统可用性与权限。' : '无法打开 SSH 终端，请检查连接与权限。'
    if (!requested) { this.finish(); return }
    // A missing acknowledgement does not prove that the server never opened
    // the PTY. Release this one ID once, unless a closed event already did so.
    if (this.phase !== 'closing') this.move('closing')
    await this.release()
  }

  private opened() {
    if (this.phase === 'closing') { void this.release(); return }
    if (this.phase !== 'opening') return
    this.move('live')
    void this.sendSize()
  }

  resize(size: Size) {
    this.desired = size
    void this.sendSize()
  }

  private async sendSize() {
    if (this.phase !== 'live' || this.resizing) return
    this.resizing = true
    try {
      while (this.phase === 'live' && this.desired && !sameSize(this.applied, this.desired)) {
        const size = this.desired
        await this.api.resize(this.host.id, this.id, size.cols, size.rows)
        this.applied = size
      }
    } catch { this.close('无法同步终端尺寸，请重新连接。') }
    finally { this.resizing = false }
  }

  write(bytes: Uint8Array): Promise<boolean> {
    if (this.phase !== 'live' || !bytes.length || this.disposed) return Promise.resolve(false)
    if (bytes.length > packetLimit || this.outstanding + bytes.length > backlogLimit || this.pending.length >= 4096) {
      this.close('输入积压过多，已停止输入。未确认的输入不会重发。')
      return Promise.resolve(false)
    }
    this.epoch++
    this.outstanding += bytes.length
    return new Promise(resolve => {
      this.pending.push({ bytes, resolve })
      if (!this.inFlight.length) void this.flush()
    })
  }

  private async flush() {
    while (this.phase === 'live' && this.pending.length) {
      // Preserve order with a single outstanding write. Coalesce rapid typing
      // behind that receipt without splitting a paste or UTF-8 key event.
      let total = 0, n = 0
      while (n < this.pending.length && total + this.pending[n].bytes.length <= packetLimit) {
        total += this.pending[n++].bytes.length
      }
      this.inFlight = this.pending.splice(0, n)
      const bytes = new Uint8Array(total)
      let offset = 0
      for (const packet of this.inFlight) {
        bytes.set(packet.bytes, offset)
        offset += packet.bytes.length
      }
      try { await this.api.write(this.host.id, this.id, encode64(bytes)) }
      catch { this.close('发送中断，未确认的输入不会重发。'); return }
      if (this.phase !== 'live') return
      this.outstanding -= total
      for (const entry of this.inFlight) entry.resolve(true)
      this.inFlight = []
    }
  }

  private drop() {
    for (const packet of this.pending) packet.resolve(false)
    for (const packet of this.inFlight) packet.resolve(false)
    this.pending = []
    this.inFlight = []
    this.outstanding = 0
  }

  private finish() {
    if (this.phase === 'closed') return
    clearTimeout(this.closeTimer)
    this.closeIssue = ''
    this.drop()
    this.unsubscribe?.()
    this.unsubscribe = undefined
    this.move('closed')
  }

  private async release() {
    if (this.phase !== 'closing') return
    const attempt = ++this.closeAttempt
    const unconfirmed = (timeout: boolean) => {
      if (this.phase !== 'closing' || attempt !== this.closeAttempt || this.disposed) return
      clearTimeout(this.closeTimer)
      this.closeIssue = timeout ? '关闭超时，状态未确认。' : '关闭失败，后台状态未确认。'
      this.move('unconfirmed')
    }
    // The bridge waits up to 2 s for exit. Expose recovery sooner than
    // the outer IPC deadline, but keep listening for an authoritative exit.
    if (!this.disposed) this.closeTimer = setTimeout(() => unconfirmed(true), 6000)
    try { await this.api.close(this.host.id, this.id) }
    catch (error) {
      unconfirmed(error instanceof Error && /超时|尚未确认|等待退出|timeout/i.test(error.message))
      return
    }
    // Success is authoritative for this unique PTY even if a later retry
    // is now pending. A late failure must never undo that confirmation.
    this.finish()
  }

  close(reason = '') {
    const previous = this.phase
    if (previous === 'closed' || previous === 'closing' || previous === 'unconfirmed') return
    this.reason = reason
    this.drop()
    if (previous === 'initial') { this.finish(); return }
    this.move('closing')
    if (previous === 'live') void this.release()
  }

  // Only a fresh user confirmation can retry an unconfirmed release.
  confirmClose() {
    if (this.phase !== 'unconfirmed') { this.close(); return }
    this.closeIssue = ''
    this.move('closing')
    void this.release()
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    clearTimeout(this.closeTimer)
    this.output = () => {}
    this.changed = () => {}
    this.close()
    this.unsubscribe?.()
    this.unsubscribe = undefined
  }
}
