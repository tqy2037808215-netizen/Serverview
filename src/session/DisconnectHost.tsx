import { useLayoutEffect, useRef, useState } from 'react'
import { CircleAlert, LoaderCircle } from 'lucide-react'
import { Modal } from '../ui'
import { endpoint } from './Connect'
import { hostLabel } from './display'
import type { DesktopChannel } from './channel'
import type { Peer } from './types'

type Props = { api: DesktopChannel; target: Peer; active: () => boolean; onClose: () => void }

export function DisconnectHost({ api, target, active, onClose }: Props) {
  const generation = useRef(api.windowGeneration)
  const attempt = useRef(0)
  const timer = useRef<number>(undefined)
  const sending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const failureText = useRef<HTMLParagraphElement>(null)
  const current = () => active() && generation.current === api.windowGeneration &&
    !api.windowHidden && !document.hidden && !api.unavailable

  useLayoutEffect(() => {
    const invalidate = () => {
      if (document.hidden || api.windowHidden || generation.current !== api.windowGeneration) {
        generation.current = -1
        onClose()
      }
    }
    const detach = api.onWindowState(invalidate)
    document.addEventListener('visibilitychange', invalidate)
    return () => {
      ++attempt.current
      clearTimeout(timer.current)
      detach()
      document.removeEventListener('visibilitychange', invalidate)
    }
  }, [api])
  useLayoutEffect(() => {
    if (failure) failureText.current?.focus()
  }, [failure])

  function submit() {
    if (sending.current) return
    if (!current()) { onClose(); return }
    const ticket = ++attempt.current
    sending.current = true
    setBusy(true)
    setFailure('')
    function failed(message: string) {
      if (ticket !== attempt.current || !current()) return
      ++attempt.current
      clearTimeout(timer.current)
      sending.current = false
      setBusy(false)
      setFailure(message)
    }
    // A positive reply only acknowledges that the bridge accepted the
    // request. The disconnect event for this exact ID closes the dialog.
    timer.current = window.setTimeout(() => failed('尚未确认断开。请检查连接状态，必要时再试。'), 8000)
    void api.call('disconnect', { host: target.id, visibility: generation.current }).catch(() =>
      failed('未能确认断开，当前连接仍保留。请检查连接组件后重试。'))
  }

  return <Modal title="断开连接" className="desk-disconnect" width={444}
    onClose={() => { if (!sending.current) onClose() }} footer={<>
      <button className="btn" data-autofocus disabled={busy} onClick={onClose}>取消</button>
      <button className="btn danger" disabled={busy} aria-busy={busy} onClick={submit}>
        {busy ? <><LoaderCircle size={15} className="sv-spin" />正在断开…</> : failure ? '重试断开' : '确认断开'}
      </button>
    </>}>
    <div className="hb-confirm">
      <div><strong><bdi>{hostLabel(target)}</bdi></strong><code dir="ltr">{endpoint(target)}</code></div>
      <p>断开后将停止采样、中断该主机的传输，并关闭它的所有终端、清除回看记录。其他主机不受影响。</p>
    </div>
    {failure && <p className="sv-issue" role="alert" tabIndex={-1} ref={failureText}>
      <CircleAlert size={16}/>{failure}
    </p>}
  </Modal>
}
