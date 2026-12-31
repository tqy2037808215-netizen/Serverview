import { createContext, useContext, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import { createPortal } from 'react-dom'
import { History, LockKeyhole, Pin } from 'lucide-react'
import { clamp, clock, faultText, decimal, STEP } from './scale'
import { buildPath, formatValue, metrics, reading, seriesColor, type ChartPoint, type Metric, type RateScale } from './series'

import { ChartInspection } from './inspection'
import { useTrendInteraction } from './useTrendInteraction'
import { ChartMenu } from './ChartMenu'
import './inspection.css'

export function useChartHover() {
  const [hover]=useState(()=>new ChartInspection())
  useLayoutEffect(()=>{
    hover.check()
    document.addEventListener('visibilitychange',hover.check)
    window.addEventListener('focus',hover.check)
    return ()=>{
      document.removeEventListener('visibilitychange',hover.check)
      window.removeEventListener('focus',hover.check)
      hover.suspend()
    }
  },[hover])
  return hover
}

export type Drag = { source: string; from: number; to: number }
export type Timeline = {
  samples: ChartPoint[]
  positions: number[]
  locked: number | null
  visible: boolean
  zoomed: boolean
  inspectZoom: ()=>void
  reset: ()=>void
  hover: ReturnType<typeof useChartHover>
  drag: Drag | null
  select: (value: Drag | null) => void
  commit: (from: number, to: number, anchor?: string) => void
}

export const TimeContext = createContext<Timeline | null>(null)

// Hover and a local pin read their own point in Trend. Neither changes
// the current values shown by the resource or its expanded details.
export function ChartReading<T extends ChartPoint>({samples,children}:{
  samples:T[]
  children:(sample:T)=>ReactNode
}) {
  const {drag,locked}=useContext(TimeContext)!
  return children(samples[clamp(drag?.to??locked??samples.length-1,0,samples.length-1)])
}

type TrendProps = {
  mode: 'main' | 'row' | 'mini'
  label: string
  first: Metric
  second?: Metric
  limit: number
  secondLimit?: number
  card?: number
  speed?: RateScale
  axes?: boolean
  unavailable?:string
}

function timeLabels(width: number, samples: ChartPoint[], main: boolean) {
  const available = Math.max(1, Math.min(main ? 12 : 7, Math.floor(width / (main ? 104 : 86))))
  const seconds=Math.round((samples[samples.length-1].tick-samples[0].tick)*2)
  // Prefer whole 5/10/15-second or minute intervals. Preserve both true
  // boundaries when displaying an irregular or short, user-zoomed range.
  const clean=[1,2,5,10,15,20,30,60,75,90,100,120,150,180,300,360,600,900,1200,1800,3600]
  // In a short zoom, avoid inserting ticks at a higher frequency than
  // the readings. Padded live windows still show their full time scale.
  const short=seconds<60 && !samples[0].padding
  const limit=Math.min(available,Math.max(1,seconds),short?Math.max(1,samples.length-1):available)
  const steps=clean.map(n=>seconds/n).find(v=>Number.isInteger(v)&&v<=limit&&v>=Math.max(2,limit*.5))??limit
  return Array.from({ length: steps + 1 }, (_, i) => {
    const ratio = i / steps
    return {
      ratio,
      time: clock(samples[0].tick + (samples[samples.length - 1].tick - samples[0].tick) * ratio),
      shift: i === 0 ? 0 : i === steps ? 100 : 50,
    }
  })
}

const halves = [0, .5, 1]
const quarters = [0, .25, .5, .75, 1]

function axisLabel(key: Metric, top: number, ratio: number, speed?: RateScale) {
  const percent = metrics[key][1] === '%'
  const small = metrics[key][1] === 'GiB' && top < .05
  const unit = speed?.unit ?? (small ? 'MiB' : metrics[key][1])
  const scale = top * (speed?.factor ?? (small ? 1024 : 1))
  const value = scale * ratio
  const precision = scale < .04 ? 4 : scale < .4 ? 3 : scale < 4 ? 2 : speed ? 3 : 1
  // Shared card axes depend on the common scale, never on a row's peak.
  const text = unit==='GiB'&&(ratio===1||scale<4) ? String(+value.toFixed(3))
    : precision === 1 ? decimal(value) : String(+value.toFixed(precision))
  return <span>{text}{percent ? '%' : ratio === 1 && <> <small className="mon-axis-unit">{unit}</small></>}</span>
}

// A pinned tooltip can outlive a layout change. An expanding sibling moves
// the plot without necessarily changing its size. Track the layout only
// while a bubble is present. No observers or animation loop while idle.
function useChartTip(area:RefObject<HTMLDivElement|null>,tip:RefObject<HTMLDivElement|null>,
  shown:boolean,ratio:number,main:boolean){
  const place=useEffectEvent(()=>{
    const bubble = tip.current
    const plot = area.current
    if (!bubble || !plot) return
    const container = plot.closest('.mon-scroll')!
    const toolbar = container.querySelector('.mon-tools')!
    const row = plot.closest('.mon-gpu-row')
    const owner = row ?? plot.closest('.mon-resource,.mon-gpu') ?? container
    const rect = plot.getBoundingClientRect()
    const port = container.getBoundingClientRect()
    const bounds = owner.getBoundingClientRect()
    const toolbarBottom = Math.max(0, toolbar.getBoundingClientRect().bottom)
    const top = toolbarBottom + 4
    const bottom = Math.min(innerHeight, port.bottom) - 5
    const lower = Math.min(bottom, bounds.bottom - 2)
    const upper = Math.max(top, bounds.top + 2)
    const x = rect.left + ratio * rect.width
    const compact = !!row || bottom - top < 102 || rect.width < 390
    // A partly visible GPU row should not borrow its neighbour's space.
    const strip = !!row && lower - upper < 60
    bubble.classList.toggle('compact', compact)
    bubble.classList.toggle('strip', strip)
    bubble.classList.toggle('short', !strip && bottom - top < 63 && Math.max(x - bounds.left, bounds.right - x) >= 218)
    const { offsetHeight: height, offsetWidth: width } = bubble
    const gap = compact ? 7 : 12
    const leftEdge = Math.max(4, port.left + 4, bounds.left + 3)
    const rightEdge = Math.min(innerWidth - 4, port.right - 5, bounds.right - 3)
    const toRight = x + gap, toLeft = x - gap - width
    const rightFits = toRight + width <= Math.min(rect.right,rightEdge)
    const leftFits = toLeft >= Math.max(rect.left,leftEdge)
    const preferRight = rightFits || (!leftFits && rightEdge - x >= x - leftEdge)
    const left = clamp(preferRight ? toRight : toLeft, leftEdge, Math.max(leftEdge,rightEdge - width))
    const fits = lower - upper >= height
    const y = row ? (rect.top + rect.bottom - height) / 2
      : main ? rect.top : rect.bottom - rect.height * .3 - height
    const minY = fits ? upper : Math.max(2, Math.min(top,bottom - height))
    const maxY = Math.max(minY,(fits ? lower : bottom) - height)
    bubble.style.left = clamp(left,4,Math.max(4,innerWidth-width-4)) + 'px'
    const rowEdge = bounds.top < top ? lower - height : upper
    let yPosition = !fits && row ? clamp(rowEdge, 2, innerHeight - height - 2) : clamp(y,minY,maxY)
    if (strip && left < x && x < left + width) {
      if (rect.bottom + 4 + height <= lower) yPosition = rect.bottom + 4
      else if (rect.top - 4 - height >= upper) yPosition = rect.top - 4 - height
    }
    bubble.style.top = yPosition + 'px'
    bubble.style.visibility = !rect.width || rect.bottom <= toolbarBottom || rect.top >= port.bottom ? 'hidden' : 'visible'
  })
  useLayoutEffect(()=>{if(shown)place()})
  useLayoutEffect(()=>{
    const plot=area.current
    const container=plot?.closest('.mon-scroll')
    if(!shown||!plot||!container)return
    const reposition=()=>place()
    const observer=new ResizeObserver(reposition)
    observer.observe(container)
    observer.observe(plot)
    for(const item of container.querySelectorAll('.mon-tools,.mon-layout,.board-primary,.board-secondary,.mon-resource,.mon-gpu,.board-multi')){
      observer.observe(item)
    }
    container.addEventListener('scroll',reposition,{passive:true})
    window.addEventListener('resize',reposition)
    return ()=>{
      observer.disconnect()
      container.removeEventListener('scroll',reposition)
      window.removeEventListener('resize',reposition)
    }
  },[area,shown])
}

export function Trend({ mode, label, first, second, limit, secondLimit = limit, card = 0, speed, axes, unavailable }: TrendProps) {
  const timeline = useContext(TimeContext)!
  const { samples, positions, locked, drag } = timeline
  const id = useId().replace(/:/g, '')
  const tip = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const main = mode === 'main'
  const anchor = main ? 'main' : mode === 'row' ? 'gpu' + card : first === 'read' ? 'disk' : first === 'rx' ? 'network' : first
  const last = samples.length - 1
  const { w, h } = size
  const curves = useMemo(() => {
    const keys = second ? [first, second] : [first]
    return keys.map((key, i) => {
      const max = i ? secondLimit : limit
      const values=samples.map(s=>reading(s,key,card))
      const start=values.findIndex(n=>n!==null)
      const path = w ? buildPath(values,w,h,max,key==='used',positions)
        : {line:'',area:''}
      return { key, color: seriesColor(key), max, start, values, ...path }
    })
  }, [samples, first, second, limit, secondLimit, card, w, h, positions])
  const labels = useMemo(() => timeLabels(w, samples, main), [w, samples, main])
  const plotKey=first+'-'+(second??'')+'-'+card
  const {area,index,firstValid,pinned,cursor,showTip,handlers,actions}=useTrendInteraction(
    timeline,curves,id,plotKey,anchor,w,h)
  const sample=samples[index]
  const ratio=positions[index]
  const sparse=firstValid>0&&(last-firstValid<4||(1-positions[firstValid])*w<24)
  useChartTip(area,tip,showTip&&w>0,ratio,main)
  useLayoutEffect(() => {
    const target = area.current!
    function update() {
      const { width, height } = target.getBoundingClientRect()
      if (width && height) setSize(s => s.w === width && s.h === height ? s : { w: width, h: height })
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(target)
    return () => observer.disconnect()
  }, [])

  const stamp = clock(sample.tick)
  const span = drag ? Math.abs(drag.to - drag.from) : 0
  const noData = w>0&&curves.every(curve => !curve.line)
  const startAt=curves.reduce((earliest,{start})=>start<0?earliest:Math.min(start,earliest),last)
  const emptyWidth = firstValid ? positions[startAt] * w : 0
  // The fixed time range often has just one point at the right edge on
  // startup. Explain the gap once, only in the unused part of the main plot.
  const showStart = main && !noData && !cursor && h>=94 && emptyWidth>=184 && emptyWidth>w*.38
  const aria = [stamp, ...curves.map(({ key }) => metrics[key][0] + ' ' + formatValue(key, reading(sample, key, card),speed))].join('，')
  // Use the measured plot, not the whole page. A small chart always has
  // both boundaries; extra graduations appear as it gains usable height.
  const levels = main || (axes && h >= 112) ? quarters : halves
  // Scrubbing changes only the reading, cursor and marks. Avoid walking all
  // SVG paths, gradients and axis labels for each pointer movement.
  const backdrop = useMemo(() => <>
        {levels.map(t => (
          <div key={t} className="mon-gridline" style={{ bottom: t * 100 + '%' }}>
            {(main || axes) && axisLabel(first, limit, t, speed)}
            {(main || axes) && second === 'used' && axisLabel('used', secondLimit, t)}
          </div>
        ))}
        {(mode !== 'mini' || axes) && labels.map(({ ratio: r, time, shift }) =>
          <span className="mon-x-label" key={r} data-edge={r === 0 ? 'start' : r === 1 ? 'end' : undefined}
            style={{ left: r * 100 + '%', transform: 'translateX(-' + shift + '%)' }}>{time}</span>
        )}
        {!!w && <svg className="mon-graph" width="100%" height="100%" viewBox={'0 0 ' + w + ' ' + h} preserveAspectRatio="none" aria-hidden="true">
          {curves.map(({ key, color, area }) => <g key={key}>
            <defs>
              <linearGradient id={id + key} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={color} stopOpacity={main ? .14 : .2} />
                <stop offset="100%" stopColor={color} stopOpacity=".005" />
              </linearGradient>
            </defs>
            <path d={area} fill={'url(#' + id + key + ')'} />
          </g>)}
          {curves.map(({ key, line, color }) => <path key={key} d={line} fill="none" stroke={color} vectorEffect="non-scaling-stroke" strokeWidth={main ? 2.2 : 1.7} strokeLinejoin="round" strokeLinecap="round" />)}
          {sparse && last-firstValid<4 && curves.map(({key,color,max})=>
            samples.slice(firstValid,last).map((sample,i)=>{
              const n=reading(sample,key,card)
              return n===null?null:<circle key={key+i} cx={positions[firstValid+i]*w} cy={(1-clamp(n/max,0,1))*h} r={main?3:2.4}
                fill={color} stroke="var(--panel)" strokeWidth={1}/>
            }))}
        </svg>}
  </>, [levels,main,axes,first,limit,speed,second,secondLimit,mode,labels,w,h,curves,id,sparse,last,firstValid,samples,card,positions])
  return (
    <div className={'mon-trend mon-trend-' + mode} data-reading={main ? anchor : undefined} data-metric={first} data-dual={second==='used'} data-axes={axes && !main || undefined}>
      <div className="mon-plot" ref={area} aria-label={label} role="slider" aria-valuemin={0} aria-valuemax={last-firstValid} aria-valuenow={Math.max(0,index-firstValid)} aria-valuetext={aria}
        data-pinned={pinned||undefined} data-compare={locked!==null||undefined}
        aria-haspopup="menu" aria-expanded={!!actions} aria-description="单击曲线标记本图，单击空白取消。右键对照全部图表，拖选放大。"
        tabIndex={0} {...handlers}>
        {backdrop}
        {showStart && <span className="mon-history-start" style={{left:emptyWidth/2}}>
          <History size={14} aria-hidden/>记录始于 {clock(samples[startAt].tick)}
        </span>}
        {noData && <span className="mon-no-chart">{unavailable || faultText[sample.reason] || '暂无读数'}</span>}
        {!!span && drag && <div className="mon-drag" style={{ left: positions[Math.min(drag.from, drag.to)] * 100 + '%', width: Math.abs(positions[drag.to]-positions[drag.from]) * 100 + '%' }} />}
        {cursor && <div className="mon-cross" style={{ left: ratio * 100 + '%' }} />}
        {(cursor || main || sparse) && curves.map(({ key, color, max }) => {
          const n = reading(sample, key, card)
          return n === null ? null : <span key={key} className="mon-dot" style={{ bottom: clamp(n/max,0,1) * 100 + '%', left: ratio * 100 + '%', background: color }} />
        })}
        {showTip && w > 0 && createPortal(<div ref={tip} className="mon-tip" role="tooltip" data-pinned={pinned||undefined} data-device={'GPU '+card}>
          <div>{pinned?<><Pin size={12}/><span>标记</span></>:locked !== null && <LockKeyhole size={12} />}
            <time dateTime={new Date(sample.tick*STEP).toISOString()}>{stamp}</time>
          </div>
          {curves.map(({ key, color }) => <div key={key}>
            <i style={{ background: color }} />{metrics[key][0]}<b>{formatValue(key, reading(sample, key, card),speed)}</b>
          </div>)}
          {curves.some(c => reading(sample,c.key,card)===null) && (unavailable||sample.reason!=='ok')&&<span>{unavailable||faultText[sample.reason]}</span>}
        </div>, document.body)}
      </div>
      {actions&&<ChartMenu {...actions}/>}
    </div>
  )
}
