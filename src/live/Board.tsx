import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowDown, ArrowUp, ChevronDown, CircleAlert, Cpu, Gpu, HardDrive, Info,
  LayoutDashboard, Maximize2, MemoryStick, Network, Thermometer, Zap,
} from 'lucide-react'
import { ChartReading, Trend } from '../monitor/Trend'
import { revealMonitorTarget } from '../monitor/position'
import { capacityGiB, totalGiB, formatValue, measured, metrics, rateNumber, rateScale, reading, seriesColor, type Metric, type VideoMetric } from '../monitor/series'
import { DisclosureTriangle, IconButton } from '../ui'
import { gib, good, type Frame } from './feed'
import type { LiveGpu, Maybe, Mount } from './types'


const resources = {
  gpu: ['GPU', Gpu], cpu: ['CPU', Cpu], mem: ['内存', MemoryStick],
  disk: ['磁盘 I/O', HardDrive], network: ['网络', Network],
} as const
type Resource=keyof typeof resources
const ids=Object.keys(resources) as Resource[]
type Preference={primary:Resource;expanded:Resource[];metric:VideoMetric|'both'}
const standard:Preference={primary:'gpu',expanded:[],metric:'both'}
const videoFields:VideoMetric[]=['util','used','temp','power']
const number=(v?:Maybe)=>good(v)?measured(v):'—'
const rate=(v?:Maybe)=>!good(v)?'—':formatValue('rx',v/1e6,rateScale(v/1e6))
const time=(ms:number)=>new Date(ms).toTimeString().slice(0,8)

function restore(key:string):Preference {
  try {
    const item=JSON.parse(localStorage.getItem(key)||'null')
    if(!item||!ids.includes(item.primary))return standard
    return {
      primary:item.primary,
      expanded:ids.filter(id=>Array.isArray(item.expanded)&&item.expanded.includes(id)),
      metric:videoFields.includes(item.metric)?item.metric:'both',
    }
  }catch{return standard}
}

/** Only a non-identifying key and display choices are persisted. */
export function useBoard(identity?:string) {
  const [prefs,setPrefs]=useState<Preference>(standard)
  const corePosition=useRef<{top:number;cursor?:number}>({top:0})
  const pending=useRef<Preference|null>(null)
  const key=useRef('')
  useEffect(()=>{
    key.current=''
    pending.current=null
    corePosition.current={top:0}
    setPrefs(standard)
    if(!identity)return
    let current=true
    void crypto.subtle.digest('SHA-256',new TextEncoder().encode(identity)).then(bytes=>{
      if(!current)return
      const hash=Array.from(new Uint8Array(bytes).subarray(0,16),b=>b.toString(16).padStart(2,'0')).join('')
      key.current='serverview.monitor.v2.'+hash
      if(pending.current)localStorage.setItem(key.current,JSON.stringify(pending.current))
      else setPrefs(restore(key.current))
    }).catch(()=>{})
    return ()=>{current=false}
  },[identity])
  const apply=(fields:Partial<Preference>)=>{
    const next={...(pending.current??prefs),...fields}
    pending.current=next
    setPrefs(next)
    if(key.current)try{localStorage.setItem(key.current,JSON.stringify(next))}catch{/* private window */}
  }
  const promote=(primary:Resource,origin:HTMLElement)=>{
    apply({primary})
    const container=origin.closest<HTMLElement>('.mon-scroll')
    // A secondary card may be several screens below the promoted graph.
    if(container) {
      container.scrollTop=0
      container.querySelector<HTMLSelectElement>('.board-selector select')?.focus({preventScroll:true})
    }
  }
  function toggle(id:Resource) {
    apply({expanded:prefs.expanded.includes(id)?prefs.expanded.filter(k=>k!==id):[...prefs.expanded,id]})
  }
  return useMemo(()=>({...prefs,apply,toggle,promote,corePosition}),[prefs])
}
type Layout=ReturnType<typeof useBoard>
export function MainSelector({layout,primary,hasGPU}:{layout:Layout;primary:Resource;hasGPU:boolean}) {
  return <label className="board-selector" title="选择主显示指标">
    <LayoutDashboard size={16}/><span>主显示</span><b>{resources[primary][0]}</b><ChevronDown size={14}/>
    <select aria-label="主显示" value={primary} onChange={e=>layout.apply({primary:e.target.value as Resource})}>
      {ids.map(id=><option key={id} value={id} disabled={!hasGPU&&id==='gpu'}>{resources[id][0]}</option>)}
    </select>
  </label>
}

function Capacity({used,total,available,color}:{used?:Maybe;total?:Maybe;available?:Maybe;color:string}){
  const valid=good(used)&&good(total)&&total>0&&used>=0&&used<=total
  const free=available===undefined?(valid?total-used:null):available
  return <div className="mon-capacity" title={valid?number(used)+' / '+number(total)+' MiB':'本次未取得容量'}>
    <div><i style={{width:(valid?used/total*100:0)+'%',background:color}}/></div>
    <span>可用 {good(total)&&total<51.2?number(free)+' MiB':capacityGiB(free,total)+' GiB'}</span>
  </div>
}

function Cores({values,coreIds,position}:{values:Maybe[];coreIds?:number[];position:Layout['corePosition']}) {
  const grid=useRef<HTMLDivElement>(null)
  // A hot-plug event can insert a lower CPU number while the user is
  // inspecting a core. Keep the kernel's number, never the visual cell index.
  const [selected,select]=useState<number>()
  const commit=useCallback((id:number)=>{
    position.current.cursor=id
    select(id)
  },[position])
  const n=coreIds?.length??values.length
  const columns=useRef(1)
  useLayoutEffect(()=>{
    const node=grid.current
    if(!node)return
    // Update the grid before the monitor restores its scroll position.
    // Resizing should not re-render every cell for every pixel dragged.
    const measure=()=>{
      const width=node.clientWidth
      if(!width)return
      const count=Math.min(n||1,width>=490?16:width>=300?8:n>=64?8:4)
      columns.current=count
      node.style.gridTemplateColumns='repeat('+count+',minmax(0,1fr))'
      node.classList.toggle('dense',width/count<41)
    }
    const observer=new ResizeObserver(measure)
    observer.observe(node)
    measure()
    node.scrollTop=position.current.top
    return ()=>observer.disconnect()
  },[n,position])
  const idAt=(i:number)=>coreIds?.[i]??i
  const max=useMemo(()=>values.reduce((a,b)=>good(b)?Math.max(a??0,b):a,null as Maybe),[values])
  // Moving the highlight touches just the previous and next cells; the
  // heat map itself changes only when its underlying sample changes.
  useLayoutEffect(()=>{
    if(selected===undefined)return
    const cell=grid.current?.children[coreIds?.indexOf(selected)??selected]
    if(!cell)return
    cell.classList.add('selected')
    return ()=>cell.classList.remove('selected')
  },[selected,coreIds,n])
  const cells=useMemo(()=>Array.from({length:n},(_,i)=>{
    const id=coreIds?.[i]??i
    const value=values[id]
    const label='CPU '+id+' · '+(good(value)?number(value)+'%':'未采到')
    return <div key={id} title={label} data-core={id} aria-label={label}
        onPointerMove={()=>select(id)} onClick={()=>commit(id)}
        style={{background:good(value)?'color-mix(in srgb,var(--chart-cpu) '+(7+value*.48)+'%,var(--panel))':'var(--line)'}}>
      <small>{id}</small><strong>{good(value)?(value>0&&value<.5?'<1':Math.round(value))+'%':'—'}</strong>
    </div>
  }),[values,coreIds,n,commit])
  // Resolve the committed CPU against each new snapshot. Pointer movement
  // only previews another cell, so it must not redirect a subsequent key.
  function cursorIndex(){
    const id=position.current.cursor
    const index=id===undefined?0:coreIds?.indexOf(id)??id
    return index>=0&&index<n?index:0
  }
  function move(pos:number){
    const next=Math.max(0,Math.min(pos,n-1))
    commit(idAt(next))
    const cell=grid.current?.children[next]
    if(cell instanceof HTMLElement)revealMonitorTarget(cell)
  }
  function focus(){
    const node=grid.current
    const index=cursorIndex()
    if(!node?.matches(':focus-visible')){
      const id=idAt(index)
      position.current.cursor=id
      select(v=>v??id)
      return
    }
    move(index)
    // Native Tab may scroll the whole grid after the focus handler.
    requestAnimationFrame(()=>{
      if(document.activeElement===node&&node.matches(':focus-visible'))revealMonitorTarget(node)
    })
  }
  return <div className="board-cores">
    <div className="board-core-title"><h3>逻辑核心</h3><span>逐核利用率</span>
      <b>{selected!==undefined?'CPU '+selected+' · '+(good(values[selected])?number(values[selected])+'%':'未采到'):'最高 '+(good(max)?number(max)+'%':'—')}</b>
    </div>
    <div ref={grid} className="mon-core-map" tabIndex={0}
      aria-label="逻辑核心利用率，方向键逐个查看" role="group"
      onScroll={event=>{position.current.top=event.currentTarget.scrollTop}}
      onPointerLeave={()=>select(document.activeElement===grid.current?position.current.cursor:undefined)}
      onBlur={()=>select(undefined)} onFocus={focus}
      onKeyDown={e=>{
        const cols=columns.current
        const i=cursorIndex()
        const choices:Record<string,number>={ArrowLeft:i-1,ArrowRight:i+1,ArrowUp:i-cols,ArrowDown:i+cols,Home:0,End:n-1}
        if(!Object.hasOwn(choices,e.key))return
        e.preventDefault();e.stopPropagation();move(choices[e.key])
      }}>
      {cells}
    </div>
  </div>
}

function Volumes({items}:{items:Mount[]}) {
  return <div className="lv-volumes">
    <h3>挂载点容量{items.length>0&&<time>{time(items[0].at)}</time>}</h3>
    {items.length?items.map(m=><div className="lv-volume" key={m.name}>
      <div><b title={m.name}>{m.name}</b><span>{capacityGiB(m.usedMiB,m.totalMiB)} / {totalGiB(m.totalMiB,m.usedMiB)} GiB</span></div>
      <div className="lv-disk-bar"><i style={{width:(good(m.totalMiB)&&good(m.usedMiB)&&m.totalMiB?Math.min(100,m.usedMiB*100/m.totalMiB):0)+'%'}}/></div>
      <span>可用 {capacityGiB(m.availableMiB,m.totalMiB)} GiB</span>
    </div>):<p>本次未取得挂载点容量</p>}
  </div>
}
const Summary=memo(function Summary({pair,frames,card=0}:{pair:Metric[];frames:Frame[];card?:number}){
  const series=pair.map(m=>{
    const values=frames.map(f=>reading(f,m,card)).filter(good)
    return {m,values}
  })
  return <div className="board-summary">
    <div className="board-stat-line"><span>当前区间</span><span>最低</span><span>平均</span><span>最高</span></div>
    {series.map(({m,values})=>{
      const val=(n:number)=>!values.length?'—':metrics[m][1]==='GiB'?capacityGiB(n*1024):(metrics[m][1]==='MB/s'&&n>0&&n<1?n<.01?'<0.01':String(+n.toFixed(2)):measured(n))
      return <div className="board-stat-line" key={m}>
        <span>{metrics[m][0]} <small>{metrics[m][1]}</small></span>
        <b>{val(Math.min(...values))}</b><b>{val(values.reduce((x,y)=>x+y,0)/values.length)}</b><b>{val(Math.max(...values))}</b>
      </div>
    })}
  </div>
})

type Shared={frame:Frame;frames:Frame[];main:boolean;layout:Layout}
type SystemKey=Exclude<Resource,'gpu'>
const channels:Record<SystemKey,Metric[]>={cpu:['cpu'],mem:['mem'],disk:['read','write'],network:['rx','tx']}
function CardHead({id,layout,main,detailId,title,subtitle,controls}:{
  id:Resource;layout:Layout;main:boolean;detailId:string;title?:string;subtitle?:ReactNode;controls?:ReactNode
}){
  const [label,Icon]=resources[id]
  const expanded=layout.expanded.includes(id)
  return <header className="board-card-head">
    <button className={'mon-res-head'+(id==='gpu'?' mon-device-title':'')} aria-expanded={expanded}
      aria-controls={expanded?detailId:undefined} aria-label={(expanded?'收起':'展开')+label+'详情'} title={(expanded?'收起':'展开')+label+'详情'}
      onClick={()=>layout.toggle(id)}>
      <Icon size={main?22:19}/>{main?<h2>{title||label}</h2>:<h3>{title||label}</h3>}
      {subtitle}<DisclosureTriangle/>
    </button>
    {controls}
    {!main&&<IconButton className="sm board-enlarge" label={'将'+label+'设为主显示'} onClick={e=>layout.promote(id,e.currentTarget)}><Maximize2 size={15}/></IconButton>}
  </header>
}

function SystemCard({id,frame,frames,main,layout}:{id:SystemKey}&Shared) {
  const uid=useId()
  const raw=frame.raw
  const isCPU=id==='cpu',isMem=id==='mem',disk=id==='disk'
  const denied=raw?.denied?.includes(id)
  const note=denied?'无读取权限':undefined
  const [first,second]=channels[id]
  const opened=layout.expanded.includes(id)
  const maximum=useMemo(()=>{
    if(isCPU)return 100
    if(isMem)return Math.max(0,...frames.map(f=>gib(f.raw?.memTotalMiB)||0))||1
    let peak=0
    for(const f of frames)peak=Math.max(peak,reading(f,first)||0,reading(f,second)||0)
    if(peak===0)return 1
    const unit=10**Math.floor(Math.log10(peak))
    return Math.max(.000001,Math.ceil(peak/unit)*unit)
  },[first,second,frames,isCPU,isMem])
  const firstSpeed=disk?raw?.readBps:raw?.rxBps
  const secondSpeed=disk?raw?.writeBps:raw?.txBps
  const speed=useMemo(()=>!isCPU&&!isMem?rateScale(maximum):undefined,[isCPU,isMem,maximum])
  const value=(v?:Maybe)=>speed&&good(v)?rateNumber(v/1e6,speed):'—'
  const smallMemory=isMem&&good(raw?.memTotalMiB)&&raw.memTotalMiB<51.2
  const physical=(value?:Maybe)=>smallMemory?number(value):capacityGiB(value,raw?.memTotalMiB,raw?.memUsedMiB)
  const memoryUnit=smallMemory?'MiB':'GiB'
  const avg=useMemo(()=>{
    if(!isCPU)return null
    const measured=frames.map(f=>reading(f,first)).filter(good)
    return measured.length?measured.reduce((a,b)=>a+b,0)/measured.length:null
  },[frames,first,isCPU])
  const memFree=good(raw?.memTotalMiB)&&good(raw?.memUsedMiB)?raw.memTotalMiB-raw.memUsedMiB:null
  const validPercent=good(raw?.memUsedMiB)&&good(raw?.memTotalMiB)&&raw.memTotalMiB>0?raw.memUsedMiB/raw.memTotalMiB*100:null
  return <section className={'mon-resource panel board-card mon-'+id+(opened?' expanded':'')+(main?' board-feature':'')}
      data-resource={id} data-reading={id}>
    <div className="board-body">
    <CardHead id={id} main={main} layout={layout} detailId={uid}
      subtitle={isCPU&&raw?.cores?.length?<span className="board-thread-count">{raw.coreIds?.length??raw.cores.length} 线程</span>:null}
      controls={denied&&<span className="board-permission"><CircleAlert size={14}/>{note}</span>}/>
    <div className="board-overview">
      <button className="board-measures" tabIndex={-1} type="button" aria-expanded={opened}
        title={(opened?'收起':'展开')+resources[id][0]+'详情'} onClick={()=>layout.toggle(id)}>
        {isCPU?<><div className="mon-res-number">{number(raw?.cpu)}<span>%</span></div>
          <span className="board-subline">区间平均 {number(avg)}%</span></>:isMem?<>
          <div className="mon-res-number">{physical(raw?.memUsedMiB)}<small> / {physical(raw?.memTotalMiB)} {memoryUnit}</small></div>
          <span className="board-subline">可用 {physical(memFree)} {memoryUnit}</span>
        </>:<div className="mon-rates" data-unit={speed?.unit}>
          <span><i style={{background:seriesColor(first)}}/>{disk?'读':<ArrowDown size={14} aria-label="接收"/>}<strong>{value(firstSpeed)}</strong><small>{speed?.unit}</small></span>
          <span><i style={{background:seriesColor(second)}}/>{disk?'写':<ArrowUp size={14} aria-label="发送"/>}<strong>{value(secondSpeed)}</strong><small>{speed?.unit}</small></span>
        </div>}
      </button>
      <Trend label={resources[id][0]+'趋势'} mode={main?'main':'mini'} first={first} second={second} limit={maximum} speed={speed} axes unavailable={note}/>
    </div>
    </div>
    {opened&&<section id={uid} className={'mon-detail mon-detail-'+id}>
      {denied?<><p>当前账号无权读取{resources[id][0]}计数器。</p>{disk&&raw?.mounts&&<Volumes items={raw.mounts}/>}</>:isCPU?(raw?.cores?.length?<Cores values={raw.cores} coreIds={raw.coreIds} position={layout.corePosition}/>:<p>此时刻没有核心读数</p>):isMem?
        <><h3>物理内存 <span>{number(validPercent)}%</span></h3>
        <Capacity used={raw?.memUsedMiB} total={raw?.memTotalMiB} color={seriesColor('mem')}/>
        {good(raw?.memUsedMiB)&&<p className="board-mem-basis">已用 {number(raw.memUsedMiB)} MiB，按总量减去系统可用量计算。</p>}
        <Summary frames={frames} pair={channels.mem}/></>:disk?
        <><h3>磁盘读写</h3>{raw?.disks?.length?raw.disks.map(d=><div className="lv-detail" key={d.name}><b>{d.name}</b><span>读 {rate(d.readBps)}</span><span>写 {rate(d.writeBps)}</span></div>):<p>未取得磁盘计数器</p>}
        {raw?.mounts&&<Volumes items={raw.mounts}/>}</>:
        <><h3>网卡收发</h3>{raw?.interfaces?.length?raw.interfaces.map(d=><div className="lv-detail" key={d.name}><b>{d.name}</b><span>收 {rate(d.rxBps)}</span><span>发 {rate(d.txBps)}</span></div>):<p>未取得网卡计数器</p>}</>}
    </section>}
  </section>
}

type GPUProps=Shared&{model:LiveGpu;info?:()=>void}
function DeviceCard({model,frame,frames,main,layout,info}:GPUProps){
  const uid=useId()
  const g=frame.raw?.gpus.find(v=>v.index===model.index)
  const expanded=layout.expanded.includes('gpu')
  const which=layout.metric
  const cap=useMemo(()=>{
    let maximum=0
    for(const point of frames) {
      const device=point.raw?.gpus.find(v=>v.index===model.index)
      maximum=Math.max(maximum,gib(device?.totalMiB)??0,gib(device?.usedMiB)??0)
    }
    return maximum||1
  },[model.index,frames])
  const first=which==='both'?'util':which
  const limit=useMemo(()=>{
    const values=frames.map(f=>reading(f,first,model.index)).filter(good)
    if(first==='util'||first==='temp')return Math.max(100,...values)
    if(first==='used')return Math.max(cap,...values)
    return Math.max(model.limit||1,Math.ceil(Math.max(0,...values)/10)*10)
  },[first,model.index,frames,cap,model.limit])
  const units=metrics[first][1]
  const interval=useMemo(()=>{
    const loads=frames.map(f=>reading(f,first,model.index)).filter(good)
    if(!loads.length)return ''
    const unit=units==='%'?'%':' '+units
    const fmt=(n:number)=>units==='GiB'?capacityGiB(n*1024):number(n)
    return (which==='both'?'利用率均值 ':'区间平均 ')+fmt(loads.reduce((a,b)=>a+b,0)/loads.length)+unit+' · 峰值 '+fmt(Math.max(...loads))+unit
  },[frames,first,model.index,units,which])
  const select=(v:VideoMetric)=>layout.apply({metric:which===v?'both':v})
  const annotation=which==='both'?'利用率与显存':metrics[first][0]
  return <section className={'mon-gpu single panel board-card board-device'+(expanded?' expanded':'')+(main?' board-feature':'')} data-resource="gpu" data-reading="gpu">
    <div className="board-body">
    <CardHead id="gpu" main={main} layout={layout} title={main?model.name:'GPU '+model.index}
      subtitle={<span className="board-thread-count">{main?'GPU '+model.index:model.name}</span>}
      detailId={uid} controls={main&&info?<IconButton className="sm" label="采集详情" onClick={info}><Info size={17}/></IconButton>:undefined}/>
    <div className="mon-metrics">
      {videoFields.map(key=>{
        const values={util:g?.util,used:gib(g?.usedMiB),temp:g?.temp,power:g?.power}
        return <div key={key}>
          <button type="button" aria-pressed={which===key} title={which===key?'恢复利用率与显存对照':'查看'+metrics[key][0]+'趋势'}
            className="board-number" onClick={()=>select(key)}>
            <span className="mon-metric-title">
              {key==='temp'?<Thermometer size={17}/>:key==='power'?<Zap size={16}/>:<span className="mon-color" style={{background:seriesColor(key)}}/>}
              {metrics[key][0]}</span>
            <span className="mon-value">{key==='used'?capacityGiB(g?.usedMiB,g?.totalMiB):number(values[key])}
              {key==='used'?<small> / {totalGiB(g?.totalMiB,g?.usedMiB)} GiB</small>:key==='power'?<small>{good(g?.limit)?' / '+number(g.limit):''} W</small>:<span>{metrics[key][1]}</span>}
            </span>
          </button>
          {key==='used'&&<Capacity used={g?.usedMiB} total={g?.totalMiB} color={seriesColor('used')}/>}
        </div>
      })}
    </div>
    <div className="board-trend-caption">
      {which==='both'?<><span>利用率与显存</span><small>{interval}</small></>:
       <><span><i style={{background:seriesColor(first)}}/>{metrics[first][0]} · {units}</span><small>{interval}</small>
         <button className="board-restore" onClick={()=>layout.apply({metric:'both'})}>恢复双曲线</button></>}
    </div>
    <div className="board-gpu-chart">
      <Trend mode={main?'main':'row'} axes label={'GPU '+model.index+' '+annotation+'趋势'} first={first}
        second={which==='both'?'used':undefined} limit={limit} secondLimit={cap} card={model.index}/>
    </div>
    </div>
    {expanded&&<div className="mon-detail board-device-detail" id={uid}>
      <Summary pair={videoFields} frames={frames} card={model.index}/>
    </div>}
  </section>
}

type Props={
  layout:Layout;primary:Resource;frame:Frame;frames:Frame[];models:LiveGpu[];shown:boolean
  info?:()=>void;multiple:ReactNode;processes?:ReactNode
}
export function MonitorBoard({layout,primary,frame,frames,models,info,multiple,processes,shown}:Props){
  function panel(id:Resource,main:boolean){
    if(id==='gpu'&&models.length!==1)
      return <div className={'board-multi'+(main?' board-feature':'')} data-resource="gpu" key="gpu">{multiple}</div>
    const props={layout,frames,main}
    return <ChartReading key={id==='gpu'?'gpu'+models[0].index:id} samples={frames}>
      {sample=>id==='gpu'
        ? <DeviceCard {...props} frame={sample} model={models[0]} info={info}/>
        : <SystemCard {...props} frame={sample} id={id}/>}
    </ChartReading>
  }
  // Process snapshots keep arriving during a lock. Reuse the graph elements
  // for this interval; hidden boards release their SVGs and observers.
  const panels=useMemo(()=>shown?{
    main:panel(primary,true),
    others:ids.filter(id=>id!==primary&&(id!=='gpu'||models.length>0)).map(id=>panel(id,false)),
  }:null,[shown,primary,models,layout,frames,info,multiple])
  return <div className={'board-grid'+(!models.length?' no-graphics':'')} data-focused={primary}>
    <div className="board-primary">
      {shown&&!models.length&&<div className="board-note board-no-gpu" role="status">
        <CircleAlert size={15}/>{frame.raw?.gpuIssue||'此区间未取得 GPU 数据'}
      </div>}
      {panels?.main}
      {shown&&models.length>0&&frame.raw?.gpuIssue&&<div className="board-note"><CircleAlert size={15}/>{frame.raw.gpuIssue}</div>}
      {processes}
    </div>
    <div className="mon-system board-secondary">
      {panels?.others}
    </div>
  </div>
}

