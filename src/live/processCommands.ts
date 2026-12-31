import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { ProcessActions, ProcessApproval, ProcessOutcome } from './types'
import { approved, displayField, unavailable, type Detail, type Row } from './processData'

type Notice = { text: string; warning?: boolean }
type Review =
  | { phase: 'checking' }
  | { phase: 'failed'; reason: string }
  | { phase: 'review'; approval: ProcessApproval; until: number; deadline: number }

const expired = '核验已过期，未发送结束请求。请重新核验。'
const outcomes: Record<ProcessOutcome['state'], Notice> = {
  exited: { text: '已确认进程退出。' },
  gone: { text: '进程已不在运行，未发送结束请求。' },
  sent: { text: '已发送退出请求，尚未确认进程退出。请稍后刷新进程。' },
  uncertain: { text: '无法确认结束请求的结果。请刷新并核对进程，不会自动重试。', warning: true },
}

export function remaining(review: Extract<Review, { phase: 'review' }>) {
  return Math.min(review.until - Date.now(), review.deadline - performance.now())
}

function explain(error: unknown) {
  return error instanceof Error ? displayField(error.message)?.slice(0, 240) : null
}

export function useProcessCommands(actions: ProcessActions | undefined, rows: Row[], inspecting: boolean, ended: boolean, active: boolean) {
  const [review, setReview] = useState<Review | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [busy, setBusy] = useState<'refresh' | 'ending' | null>(null)
  const pending = useRef(false)
  const target = useRef<Detail | null>(null)
  const request = useRef(0)
  const consumed = useRef(new Set<string>())
  const alive = useRef(true)
  const cancel = useCallback(() => {
    request.current++
    target.current = null
    setReview(null)
  }, [])
  const blocked = (detail: Detail) => {
    const reason = unavailable(detail, actions, rows, inspecting, ended || !active)
    if (reason) return reason
    if (pending.current) return '正在处理上一项操作，请稍候。'
    if (detail.records.some(item => item.identity && consumed.current.has(item.identity)))
      return '已处理此快照，请刷新后再核对。'
    return ''
  }

  function fail(reason: string) {
    request.current++
    target.current = null
    setReview({ phase: 'failed', reason })
  }
  useLayoutEffect(() => {
    alive.current = true
    return () => { alive.current = false; request.current++ }
  }, [])
  useLayoutEffect(() => {
    if (!consumed.current.size || !rows.length) return
    const present = new Set(rows.map(item => item.identity))
    for (const id of consumed.current) if (!present.has(id)) consumed.current.delete(id)
  }, [rows])
  useLayoutEffect(() => {
    if (!review || review.phase === 'failed') return
    const hide = () => {
      if (document.hidden && target.current) fail('窗口已隐藏，原核验已失效。请重新核验。')
    }
    document.addEventListener('visibilitychange', hide)
    return () => document.removeEventListener('visibilitychange', hide)
  }, [review])
  // Invalidate even a pending reply. Leaving and re-entering the same
  // machine must never restore a confirmation for its previous generation.
  const reason = target.current && blocked(target.current)
  useLayoutEffect(() => {
    if (!active) cancel()
    else if (reason) fail(reason)
  }, [active, reason, cancel])
  useLayoutEffect(() => {
    if (review?.phase !== 'review') return
    const timer = window.setTimeout(() => fail(expired), Math.max(0, remaining(review)))
    return () => clearTimeout(timer)
  }, [review])

  async function prepare(detail: Detail) {
    if (!actions || blocked(detail) || target.current) return
    if (actions.isCurrent?.()===false) { fail(expired); return }
    target.current = detail
    const generation = ++request.current
    const wall = Date.now()
    const monotonic = performance.now()
    setReview({ phase: 'checking' })
    try {
      const approval = await actions.prepare(detail.selected)
      if (generation !== request.current) return
      if (!approved(detail, approval)) {
        fail('核验结果与选中的 PID、程序、账号或 GPU 不符。请刷新后重新选择。')
        return
      }
      // Count network time against the short-lived, single-use grant.
      const ttl = Math.min(20_000, approval.expiresInMs)
      const next: Review = { phase: 'review', approval, until: wall + ttl, deadline: monotonic + ttl }
      if (remaining(next) <= 0) fail(expired)
      else setReview(next)
    } catch (error) {
      if (generation === request.current) fail(explain(error) || '无法核验进程身份，未发送结束请求。')
    }
  }

  function submit(detail: Detail, input: string): boolean {
    if (!actions || review?.phase !== 'review' || target.current !== detail || blocked(detail) ||
      !approved(detail, review.approval) || input !== String(detail.selected.pid)) return false
    if (remaining(review) <= 0 || actions.isCurrent?.()===false) { fail(expired); return false }
    pending.current = true
    for (const item of detail.records) if (item.identity) consumed.current.add(item.identity)
    cancel()
    setBusy('ending')
    const title = actions.hostLabel + ' · PID ' + detail.selected.pid + ' · '
    setNotice({ text: title + '正在提交结束请求…' })
    // Never retry. Even a timeout may follow a successful delivery.
    void (async () => {
      let result: Notice
      try {
        const outcome = await actions.terminate(detail.selected, review.approval.token)
        result = outcome && Object.hasOwn(outcomes, outcome.state) ? outcomes[outcome.state] : outcomes.uncertain
      } catch (error) {
        const text = explain(error)
        result = text ? { text: text + ' 请刷新核对，不会自动重试。', warning: true } : outcomes.uncertain
      }
      if (!alive.current) return
      pending.current = false
      setBusy(null)
      setNotice({ ...result, text: title + result.text })
    })()
    return true
  }

  async function refresh() {
    if (!actions?.canAct || pending.current || target.current || ended || inspecting || !active) return
    pending.current = true
    setBusy('refresh')
    try {
      await actions.refresh()
      if (alive.current) setNotice(null)
    } catch (error) {
      if (alive.current) setNotice({ text: explain(error) || '刷新进程失败，请重试。', warning: true })
    } finally {
      pending.current = false
      if (alive.current) setBusy(null)
    }
  }

  return { review, prepare, submit, cancel, blocked, notice, busy, refresh, dismiss: () => setNotice(null) }
}

export type ProcessCommands = ReturnType<typeof useProcessCommands>
