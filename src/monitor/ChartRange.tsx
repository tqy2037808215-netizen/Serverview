import { useEffectEvent, useLayoutEffect, useRef } from 'react'
import { ChevronDown, History } from 'lucide-react'
import { inspectionLifetime } from './inspection'

export const chartMinutes = [1, 5, 15, 60] as const
export const rangeLabel = (n: number) => n === 60 ? '最近 1 小时' : '最近 ' + n + ' 分钟'

export function ChartRange({ minutes, zoomed, onRange }: {
  minutes: number; zoomed: boolean; onRange: (minutes: number) => void
}) {
  return <label className="mon-range" title="图表范围以最新样本为准，切换范围不改变采样间隔">
    <History size={16} />
    <span>图表范围</span>
    <b>{zoomed ? '框选区间' : rangeLabel(minutes)}</b>
    <ChevronDown size={14} />
    <select aria-label="图表范围" value={zoomed ? 'zoom' : minutes}
      onChange={e => onRange(Number(e.target.value))}>
      {zoomed && <option disabled value="zoom">框选区间</option>}
      {chartMinutes.map(n => <option value={n} key={n}>{rangeLabel(n)}</option>)}
    </select>
  </label>
}

// Only a deliberate comparison or zoom starts a new inspection period.
// Keep the deadline with that view, even across a tab switch or a redaction.
export const returnDeadline = () => performance.now() + inspectionLifetime

export function useAutoReturn(expires: number | undefined, visible: boolean, dragging: boolean, reset: () => void) {
  const toolbar = useRef<HTMLElement>(null)
  const resume = useEffectEvent(reset)
  useLayoutEffect(() => {
    if (expires === undefined || !visible || dragging) return
    const deadline = expires
    let timer: number | undefined
    function check() {
      clearTimeout(timer)
      const left = deadline - performance.now()
      if (left <= 0 || left > inspectionLifetime) resume()
      else timer = window.setTimeout(check, Math.ceil(left))
    }
    document.addEventListener('visibilitychange', check)
    window.addEventListener('focus', check)
    check()
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', check)
      window.removeEventListener('focus', check)
    }
  }, [expires, visible, dragging])
  return toolbar
}
