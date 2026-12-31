// Times on the chart use fractional ticks. Sampling cadence is set separately in live/feed.ts.
export const STEP = 2000
export const clock = (tick: number) => new Date(tick * STEP).toTimeString().slice(0, 8)
export const decimal = (n: number) => Number(n.toFixed(1)).toString()
export const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n))
export type Fault = 'ok' | 'offline' | 'permission' | 'missing'

export const faultText = {
  ok: '',
  offline: '连接中断',
  permission: '无 GPU 读取权限',
  missing: '采样缺失',
} satisfies Record<Fault, string>
