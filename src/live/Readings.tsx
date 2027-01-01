import { useEffect, useId, useLayoutEffect, useMemo, useState, type ReactNode } from 'react'
import { Gpu, Info, Maximize2, MousePointer2, Radio, ScanSearch } from 'lucide-react'
import { LiveProcesses } from './Processes'
import { MainSelector, MonitorBoard, useBoard } from './Board'
import { DisclosureTriangle, IconButton } from '../ui'
import { ChartReading, TimeContext, Trend, useChartHover, type Drag, type Timeline } from '../monitor/Trend'
import { ChartRange, returnDeadline, useAutoReturn } from '../monitor/ChartRange'
import { sampleAtTick } from '../monitor/inspection'
import { capacityGiB, totalGiB, formatValue, measured, metrics, reading, samplePositions, seriesColor, type Metric, type VideoMetric } from '../monitor/series'
import { clock, STEP } from '../monitor/scale'
import { clearFrameDetails, gib, good, windowed, type Feed, type Frame } from './feed'
import type { LiveGpu, Maybe, ProcessActions } from './types'
import '../base.css'
import '../shell/layout.css'
import '../monitor/monitor.css'
import './live.css'
import '../monitor/review-toolbar.css'

export const labels: Record<string,string> = {
  interrupted:'采样暂时中断', stopped:'采样已停止', lost:'SSH 连接已中断',
  unavailable:'未能获取读数，请检查连接', invalid:'数据源或采样格式异常', timeout:'采样超时',
  waiting:'等待采集器', starting:'正在获取首个样本', receiving:'采样中',
}
const show = (n: Maybe | undefined) => good(n) ? measured(n) : '—'

function Key({metric}:{metric:Metric}) {
  return <span className="mon-color" style={{background:seriesColor(metric)}} />
}

function Memory({used, total}:{used?:Maybe; total?:Maybe}) {
  const ok = good(used) && good(total) && total > 0
  return <div className="mon-capacity" title={ok ? used + ' / ' + total + ' MiB' : '无可用读数'}>
    <div><i style={{width:(ok ? Math.min(100, used/total*100) : 0) + '%',background:seriesColor('used')}} /></div>
    <span>剩余 {ok ? capacityGiB(total-used,total) : '—'} GiB</span>
  </div>
}

function CardStatistics({models,frames,id}:{models:LiveGpu[];frames:Frame[];id:string}){
  const stats=useMemo(()=>models.map(card=>{
    function value(k:VideoMetric,average=false){
      const values=frames.map(f=>reading(f,k,card.index)).filter(good)
      if(!values.length)return '—'
      return formatValue(k,average?values.reduce((a,b)=>a+b,0)/values.length:Math.max(...values))
    }
    return {card,values:[value('util',true),value('used'),value('temp'),value('power')]}
  }),[models,frames])
  const columns=['平均利用率','峰值显存','最高温度','峰值功耗']
  return <section id={id} className="board-multi-stats">
    <h3>当前区间</h3>
    <div className="board-multi-columns"><b>设备</b>{columns.map(k=><span key={k}>{k}</span>)}</div>
    {stats.map(({card,values})=><div key={card.index} title={card.name}>
      <b>GPU {card.index}</b>
      {values.map((v,i)=><span data-label={columns[i]} key={i}>{v}</span>)}
    </div>)}
  </section>
}

function Multiple({models,chosen,choose,only,setOnly,frames,layout,main,info}:{
  models:LiveGpu[];chosen:number[];choose:(ids:number[])=>void;only:boolean;setOnly:(next:boolean)=>void
  frames:Frame[];layout:ReturnType<typeof useBoard>;main:boolean;info:()=>void
}) {
  const limits=useMemo(()=>{
    let used=0,temp=100,power=0
    for(const point of frames) for(const card of point.raw?.gpus??[]){
      used=Math.max(used,gib(card.totalMiB)??0,gib(card.usedMiB)??0)
      temp=Math.max(temp,card.temp??0)
      power=Math.max(power,card.power??0,card.limit??0)
    }
    return {util:100,used:used||1,temp,power:Math.ceil(power/10)*10||1}
  },[frames])
  const metric=layout.metric
  const first=metric==='both'?'util':metric
  const annotation=metric==='both'?'利用率与显存':metrics[first][0]
  function cell(key:VideoMetric,index:number,content:ReactNode){
    const selected=metric===key
    const hint=selected?'恢复利用率与显存对照':'按统一刻度对比各卡'+metrics[key][0]
    return <button className="board-compare-cell" title={hint} aria-pressed={selected}
      aria-label={'GPU '+index+' '+metrics[key][0]+' · '+hint}
      onClick={()=>layout.apply({metric:selected?'both':key})}>{content}</button>
  }
  const title = Array.from(new Set(models.map(m=>m.name)))
  const uid=useId()
  const opened=layout.expanded.includes('gpu')
  const visible=useMemo(()=>models.filter(m=>!only||!chosen.length||chosen.includes(m.index)),[models,chosen,only])
  const label=<><Gpu size={21}/><h2>{title.length===1 ? title[0] : 'GPU 设备'}</h2><span>× {models.length}</span></>
  return <section className={'mon-gpu multi panel'+(opened?' expanded':'')}>
    <header className="mon-device-head">
      <button className="mon-device-title" aria-expanded={opened} aria-controls={opened?uid:undefined}
        title={opened?'收起各卡区间统计':'展开各卡区间统计'} onClick={()=>layout.toggle('gpu')}>{label}<DisclosureTriangle/></button>
      <div className="mon-compare">
        {chosen.length ? <>
          <button className="btn sm ghost" onClick={()=>{choose([]);setOnly(false)}}>清除选择</button>
          <button className="btn sm" onClick={()=>setOnly(!only)}>{only ? '显示全部' : '仅看所选 ('+chosen.length+')'}</button>
        </> : <span className="mon-compare-note">勾选多卡对比</span>}
      </div>
      {main?<IconButton label="采集详情" onClick={info} className="sm"><Info size={17}/></IconButton>:
        <IconButton label="将GPU设为主显示" onClick={e=>layout.promote('gpu',e.currentTarget)} className="sm"><Maximize2 size={15}/></IconButton>}
    </header>
    <div className="mon-rows">
      <div className="mon-gpu-head"><div>设备</div><div className="mon-legend">
        {metric==='both'?<><Key metric="util"/>利用率<Key metric="used"/>显存</>:
          <><Key metric={first}/>{annotation}
          <button className="board-restore" onClick={()=>layout.apply({metric:'both'})}>恢复双曲线</button></>}
      </div>
        <div>利用率</div><div>显存占用</div><div>温度</div><div>功耗</div></div>
      {visible.map(m=><ChartReading key={m.index} samples={frames}>{frame=>{
        const index = m.index
        const g = frame.raw?.gpus.find(item=>item.index===index)
        const selected = chosen.includes(index)
        const toggle = ()=>{
          const next = selected ? chosen.filter(i=>i!==index) : [...chosen,index]
          choose(next)
          if (!next.length) setOnly(false)
        }
        return <div className={'mon-gpu-row'+(selected?' is-checked':'')} data-gpu={index} data-reading={'gpu'+index} onClick={e=>{
          if (!(e.target as HTMLElement).closest('label,button,input,.mon-trend')) toggle()
        }}>
          <div className="mon-gpu-pick">
            <input aria-label={'对比 GPU '+index} type="checkbox" checked={selected} onChange={toggle}/>
            <button title={m.name} onClick={toggle} aria-pressed={selected}>GPU {index}</button>
          </div>
          <Trend mode="row" axes label={'GPU '+index+' '+annotation+'趋势'} first={first} second={metric==='both'?'used':undefined}
            limit={limits[first]} secondLimit={limits.used} card={index}/>
          <div className="mon-util">{cell('util',index,<strong>{show(g?.util)}<span>%</span></strong>)}</div>
          <div className="mon-vram"><div>{cell('used',index,<><strong>{capacityGiB(g?.usedMiB,g?.totalMiB)}</strong><span> / {totalGiB(g?.totalMiB,g?.usedMiB)} GiB</span></>)}</div>
            <Memory used={g?.usedMiB} total={g?.totalMiB} /></div>
          <div className="mon-temp" title={m.name}>{cell('temp',index,show(g?.temp)+' °C')}</div>
          <div className="mon-power" title={good(g?.limit) ? '功耗上限 '+g.limit+' W' : '未提供功耗上限'}>{cell('power',index,show(g?.power)+' W')}</div>
        </div>
      }}</ChartReading>)}
    </div>
    {opened&&<CardStatistics models={visible} frames={frames} id={uid}/>}
  </section>
}

const hiddenProcesses={at:0,status:'unavailable' as const,rows:[]}
type Review = { tick?:number; zoom?:Frame[]; expires:number }

export function Readings({feed,ended,active:shown,summary,info,identity,withProcesses,refreshAction,initialRange,processActions}:{
  processActions?:ProcessActions
  feed:Feed;ended:boolean;active:boolean;summary:ReactNode;info:()=>void;identity:string;withProcesses:boolean;refreshAction:ReactNode;initialRange:number
}) {
  const layout=useBoard(identity)
  const [duration,setDuration] = useState(initialRange)
  const range=(value:number)=>{reset();setDuration(value)}
  const [review,inspect] = useState<Review|null>(null)
  const hover = useChartHover()
  const [dragging,drag] = useState<{frames:Frame[];slice:Drag}|null>(null)
  const [cards,choose] = useState<number[]>([])
  const [only,setOnly] = useState(false)
  // Only a selected interval has its own frame window. Cross-chart
  // comparison follows the same absolute sample as the live axis rolls.
  const source=shown&&!review?.zoom&&!dragging?feed.frames:null
  const live = useMemo(()=>source?windowed(source,duration*12+1):[],[source,duration])
  const frames = dragging?.frames ?? review?.zoom ?? live
  const positions=useMemo(()=>samplePositions(frames),[frames])
  const compared=review?.tick===undefined?-1:sampleAtTick(frames,review.tick)
  const locked=compared<0?null:compared
  const index = Math.min(frames.length-1,dragging?.slice.to ?? locked ?? frames.length-1)
  const active = frames[index]??feed.frames.at(-1)!
  const last=feed.frames.at(-1)?.raw
  // Missing process data must hide the old rows without unmounting a
  // focused filter or discarding the user's ordering and reading position.
  const process=withProcesses&&last&&feed.hasProcessPanel
    ? !shown?hiddenProcesses:last.processes??{at:last.at,status:'unavailable' as const,rows:[]} : undefined
  const models = useMemo(()=>{
    const table = new Map<number,LiveGpu>()
    for (const f of frames) for (const g of f.raw?.gpus??[]) table.set(g.index,g)
    return Array.from(table.values()).sort((a,b)=>a.index-b.index)
  },[frames])
  const relevantCards=useMemo(()=>models.length>1?cards.filter(id=>models.some(board=>board.index===id)):[],[models,cards])
  const primary=layout.primary==='gpu'&&!models.length?'cpu':layout.primary
  const table=process&&<LiveProcesses data={process} cards={relevantCards} at={active.tick*STEP}
    actions={processActions&&{...processActions,canAct:processActions.canAct&&shown&&!ended&&!dragging&&!review}}
    active={shown} identity={identity} inspecting={!!dragging||!!review} ended={ended}/>
  const comparison=useMemo(()=>shown&&models.length>1?<Multiple models={models} frames={frames} chosen={relevantCards}
    choose={choose} only={only} setOnly={setOnly} layout={layout} main={primary==='gpu'} info={info}/>:null,
    [shown,models,frames,relevantCards,only,layout,primary,info])
  function reset(){inspect(null);hover.clear();hover.clearMark();drag(null)}
  useLayoutEffect(()=>{if(feed.timeline)reset()},[feed.timeline])
  const outside=shown&&!dragging&&frames.length>0&&review?.tick!==undefined&&locked===null
  useLayoutEffect(()=>{if(outside)reset()},[outside])
  const toolbar=useAutoReturn(review?.expires,shown,!!dragging,reset)
  useLayoutEffect(()=>{
    if(withProcesses)return
    inspect(current=>current?.zoom?{...current,zoom:clearFrameDetails(current.zoom)}:current)
    drag(null)
  },[withProcesses])
  useLayoutEffect(()=>{if(!shown){drag(null);hover.clear()}},[shown,hover])
  useEffect(()=>{
    if(!shown)return
    const clear = ()=>{drag(null);hover.clear()}
    window.addEventListener('blur',clear)
    window.addEventListener('resize',clear)
    return ()=>{window.removeEventListener('blur',clear);window.removeEventListener('resize',clear)}
  },[shown,hover])
  const timeline=useMemo<Timeline>(()=>({
    samples:frames,positions,locked,hover,drag:dragging?.slice??null,reset,zoomed:!!review?.zoom,visible:shown,
    select:range=>drag(range?{frames,slice:range}:null),
    inspectZoom:()=>{
      if(!review?.zoom)return
      const expires=returnDeadline()
      inspect(current=>current?.zoom?{...current,expires}:current)
    },
    commit:(a,b)=>{
      const min=Math.min(a,b),max=Math.max(a,b)
      const expires=returnDeadline()
      if(a===b)inspect({tick:frames[a].tick,zoom:review?.zoom,expires})
      else inspect({zoom:frames.slice(min,max+1),expires})
      drag(null);hover.clear();hover.clearMark()
    },
  }),[frames,positions,locked,hover,dragging,review,shown])
  const selecting=!!dragging
  const comparing=!selecting&&locked!==null
  const zoomed=!!review?.zoom
  return <TimeContext.Provider value={timeline}>
    {shown&&<header className="mon-tools" ref={toolbar}
        data-review={comparing?'compare':selecting?'drag':zoomed?'zoom':undefined}>
      <h1>资源监控</h1>
      <div className="mon-toolbar-state">
        {summary}
        {zoomed&&!comparing&&!selecting?
          <span className="mon-stamp fixed"><ScanSearch size={14}/><span>回看</span>{clock(frames[0].tick)} – {clock(frames.at(-1)!.tick)}</span>:
        (comparing||selecting)&&<span className={'mon-stamp'+(comparing?' fixed':'')}>{comparing?<ScanSearch size={14}/>:<MousePointer2 size={13}/>}
          {comparing?<span>对照</span>:selecting&&<span>选取</span>}
          <time dateTime={new Date(active.tick*STEP).toISOString()}>{clock(active.tick)}</time>
        </span>}
      </div>
      <div className="mon-actions">
        {refreshAction}
        <MainSelector layout={layout} primary={primary} hasGPU={!!models.length}/>
        {review && <button className="btn mon-back sm" onClick={reset} title="从上次对照或框选起，1 分钟后自动回到最新样本">
          <Radio size={14}/>{ended?'最新样本':'返回实时'}</button>}
        <ChartRange minutes={duration} zoomed={zoomed} onRange={range}/>
      </div>
    </header>}
    <MonitorBoard mountsEnabled={withProcesses} layout={layout} models={models} info={info} primary={primary} shown={shown}
      frame={active} frames={frames} multiple={comparison} processes={table}/>
  </TimeContext.Provider>
}
