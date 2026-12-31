import { clamp, decimal, type Fault } from './scale'

export type VideoMetric = 'util' | 'used' | 'temp' | 'power'
export type Metric = VideoMetric | 'cpu' | 'mem' | 'read' | 'write' | 'rx' | 'tx'
export type ChartPoint = {
  tick: number
  padding?: boolean
  reason: Fault
  gpu: ({ util: number | null; used: number | null; temp?:number|null; power?:number|null } | undefined)[] | null
  sys: Record<Exclude<Metric, VideoMetric>, number | null> | null
}

export const metrics = {
  util: ['GPU 利用率', '%', 'gpu'],
  used: ['显存占用', 'GiB', 'ram'],
  temp: ['温度', '°C', 'temp'],
  power: ['功耗', 'W', 'power'],
  cpu: ['CPU', '%', 'cpu'],
  mem: ['内存', 'GiB', 'memory'],
  read: ['读取', 'MB/s', 'read'],
  write: ['写入', 'MB/s', 'write'],
  rx: ['接收', 'MB/s', 'in'],
  tx: ['发送', 'MB/s', 'out'],
} satisfies Record<Metric, [string, string, string]>

export const seriesColor = (key: Metric) => 'var(--chart-' + metrics[key][2] + ')'
// A measured value below display precision is different from a real zero.
// Keep up to three decimal places when a one-decimal readout would lose it.
export function measured(value:number){
  if(value>0&&value<.05)return value<.001?'<0.001':String(+value.toFixed(3))
  return decimal(value)
}
/** Use the same precision for both sides of a capacity pair. Showing the
 * used value with extra digits alone can make it look larger than the total.
 * The optional reference is the usage when formatting the total itself. */
export function capacityGiB(mib?:number|null,total?:number|null,reference=mib){
  if(mib==null||!Number.isFinite(mib))return '—'
  const value=mib/1024
  const close=total!=null&&reference!=null&&reference>0&&total>reference&&Math.min(reference,total-reference)<102.4
  if(value>=.05&&(value<4||close))return String(+value.toFixed(3))
  return measured(value)
}
export const totalGiB=(total?:number|null,used?:number|null)=>capacityGiB(total,total,used)
// The capture format is decimal MB/s. Both channels, axis and tooltip use
// the same unit for the entire visible interval, including when scrubbing.
export function rateScale(peak:number) {
  if(peak>=1000)return {factor:1e-3,unit:'GB/s'}
  if(peak>0&&peak<.001)return {factor:1e6,unit:'B/s'}
  if(peak>0&&peak<1)return {factor:1e3,unit:'kB/s'}
  return {factor:1,unit:'MB/s'}
}
export type RateScale=ReturnType<typeof rateScale>
export function rateNumber(mb:number,scale:RateScale) {
  const value=mb*scale.factor
  if(value===0)return '0'
  if(value<.01)return '<0.01'
  return value<1?String(+value.toFixed(2)):decimal(value)
}
export function formatValue(key:Metric,value?:number|null,scale?:RateScale){
  if (value==null||!Number.isFinite(value))return '—'
  const unit=metrics[key][1]
  if(unit==='MB/s'&&scale){
    const scaled=value*scale.factor
    const exact=scaled>0&&scaled<.00001?'<0.00001':String(Number(scaled.toPrecision(5)))
    return exact+' '+scale.unit
  }
  if(unit==='GiB'&&value>0&&value<.05)return measured(value*1024)+' MiB'
  if(unit==='GiB')return String(+value.toFixed(3))+' GiB'
  const formatted=unit==='MB/s'&&value>0&&value<1?value<.01?'<0.01':String(+value.toFixed(2)):measured(value)
  return formatted+(unit==='%'?'':' ')+unit
}
export function reading(sample: ChartPoint, key: Metric, card = 0): number | null {
  if (key === 'util' || key === 'used'||key==='temp'||key==='power') return sample.gpu?.[card]?.[key] ?? null
  return sample.sys?.[key] ?? null
}

// Each pixel bucket retains both extrema in temporal order. Never join a
// missing sample to the next available point, even on a compressed timeline.
export function lineSegments(values: Array<number | null>, width: number): number[][] {
  const segments: number[][] = []
  const step = Math.max(1, Math.floor(width)) / Math.max(1, values.length - 1)
  let path: number[] = []
  let lastBucket = -1
  let min = -1, max = -1, end = -1
  function flush() {
    if (min < 0) return
    const first = Math.min(min, max)
    const second = Math.max(min, max)
    if (first !== path[path.length-1]) path.push(first)
    if (second !== first) path.push(second)
    if (end !== second) path.push(end)
    min = max = end = -1
  }
  function finish() {
    flush()
    if (path.length) segments.push(path)
    path = []
    lastBucket = -1
  }
  for (let i = 0; i < values.length; i++) {
    const n = values[i]
    if (n === null || !Number.isFinite(n)) { finish(); continue }
    if (step >= 1) { path.push(i); continue }
    const bucket = Math.floor(i * step)
    if (bucket !== lastBucket) {
      flush()
      lastBucket = bucket
      if (!path.length) path.push(i)
      min = max = i
    }
    if (n < values[min]!) min = i
    if (n > values[max]!) max = i
    end = i
  }
  finish()
  return segments
}

export function samplePositions(points: ChartPoint[]) {
  if (!points.length) return []
  const start = points[0].tick
  const span = points[points.length - 1].tick - start
  return points.map(p => span > 0 ? (p.tick - start) / span : 0)
}

export function nearestPoint(x: number, positions: number[]) {
  let lo = 0
  let hi = positions.length - 1
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (positions[mid] < x) lo = mid + 1
    else hi = mid
  }
  return lo && x - positions[lo - 1] < positions[lo] - x ? lo - 1 : lo
}

export function buildPath(values: Array<number | null>, width: number, height: number, limit: number, step = false, positions?:number[]) {
  const x = (i: number) => Math.round((positions?.[i] ?? i / Math.max(1, values.length - 1)) * width * 10) / 10
  const y = (i: number) => Math.round((1 - clamp(values[i]! / limit, 0, 1)) * height * 10) / 10
  let line = ''
  let area = ''
  for (const indices of lineSegments(values, width)) {
    const start=x(indices[0])
    let previous=y(indices[0])
    let path = 'M' + start + ' ' + previous
    if (indices.length === 1) path += 'h0.1'
    else {
      // Merge horizontal runs only after rounding to the SVG's existing
      // precision. Linear graphs still turn at the last flat sample, while
      // step graphs change at the next sample's actual timestamp.
      let flat=false
      for (let j = 1; j < indices.length; j++) {
        const i = indices[j]
        const value=y(i)
        if(value===previous) {
          flat=true
          if(j===indices.length-1)path+='H'+x(i)
          continue
        }
        if(flat&&!step)path+='H'+x(indices[j-1])
        path += step ? 'H' + x(i) + 'V' + value : 'L' + x(i) + ' ' + value
        previous=value
        flat=false
      }
    }
    line += path
    area += path + 'V' + height + 'H' + start + 'Z'
  }
  return { line, area }
}
