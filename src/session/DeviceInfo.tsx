import { useEffect, useMemo, useState } from 'react'
import { ChevronRight, Cpu, Gpu, HardDrive, MemoryStick, Monitor, Network, Server } from 'lucide-react'
import { Modal } from '../ui'
import { capacity, diskSnapshot, type DiskSnapshot } from '../live/diskCapacity'
import { DiskSpace, VolumeDetails } from '../live/DiskSpace'
import { good, interfaceLabel, type Feed } from '../live/feed'
import type { DeviceSpecs, LiveReading, Maybe } from '../live/types'
import { useDelayed } from './useFeedHistory'
import './deviceInfo.css'

export type LocalInventory = {
  partial?:boolean
  system?:DeviceSpecs
  storage?:DeviceSpecs['storage']
  modules?:{totalMiB:number;kind?:string}[]
  video?:{name:string;driver?:string}[]
}

type Props = {
  readInventory?:()=>Promise<LocalInventory>
  name:string
  local:boolean
  connected:boolean
  enabled:boolean
  running:boolean
  busy:boolean
  background:boolean
  sampling?:string
  feed?:Feed
  details?:()=>void
  close:()=>void
}
function positive(n:unknown):n is number {return good(n)&&n>0}
function text(value:unknown) {
  return typeof value==='string'?value.slice(0,256).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,' ').trim():''
}

function Memory({total,used,installed}:{total?:Maybe;used?:Maybe;installed?:number}){
  const available=positive(total)&&good(used)&&used>=0&&used<=total?total-used:undefined
  return <div className="spec-memory">
    <div className="spec-amounts"><b>{positive(total)?capacity(total):'—'}</b>
      <span>{available===undefined?'可用量未知':'可用 '+capacity(available)}</span></div>
    {positive(total)&&available!==undefined&&<div className="spec-use" aria-hidden="true">
      <i style={{width:(total-available)*100/total+'%'}}/></div>}
    <div className="spec-meta">
      {positive(installed)&&<span>已安装 {capacity(installed)}</span>}
      {available!==undefined&&<span>已用 {capacity(used)}</span>}
    </div>
  </div>
}

function Processor({raw,spec}:{raw?:LiveReading;spec:DeviceSpecs}) {
  const threads=positive(spec.threads)?spec.threads:raw?.coreIds?.length||raw?.cores?.length
  const cores=positive(spec.physicalCores)&&(!threads||spec.physicalCores<=threads)?spec.physicalCores:undefined
  return <section className="spec-box spec-cpu">
    <h3><Cpu/>处理器</h3>
    <strong>{text(spec.cpu)||'型号未提供'}</strong>
    <div className="spec-meta">
      {positive(spec.sockets)&&spec.sockets<=(cores||threads||Infinity)&&<span>{spec.sockets} 颗 CPU</span>}
      {cores&&<span>{cores} 核</span>}
      {positive(threads)&&<span>{threads} 线程</span>}
    </div>
  </section>
}

function useInventory(read?:Props['readInventory']){
  const [result,set]=useState<LocalInventory|null>()
  useEffect(()=>{
    if(!read)return
    let current=true
    void read().then(value=>{if(current)set(value??null)},()=>{if(current)set(null)})
    return ()=>{current=false}
  },[read])
  return result
}

function MemoryModules({items}:{items:LocalInventory['modules']}){
  if(!Array.isArray(items))return null
  const groups=new Map<string,number>()
  for(const part of items.slice(0,256)){
    if(!positive(part?.totalMiB))continue
    const label=[text(part.kind),capacity(part.totalMiB)].filter(Boolean).join(' ')
    groups.set(label,(groups.get(label)??0)+1)
  }
  return groups.size>0?<div className="spec-meta spec-modules">
    {Array.from(groups,([label,count])=><span key={label}>{label} × {count} 条</span>)}
  </div>:null
}

function DisplayList({items}:{items:NonNullable<LocalInventory['video']>}){
  return items.map((entry,i)=><div key={i} className="spec-item">
    <strong><bdi>{text(entry.name)}</bdi></strong>
    {text(entry.driver)&&<span>驱动 {text(entry.driver)}</span>}
  </div>)
}

function Graphics({raw,spec,video}:{raw?:LiveReading;spec:DeviceSpecs;video?:LocalInventory['video']}) {
  const cards=[...(raw?.gpus??[])].sort((a,b)=>a.index-b.index)
  const list=Array.isArray(video)?video.slice(0,64).filter(item=>text(item?.name)):[]
  const normalized=(value:string)=>text(value).toLowerCase().replace(/\s+/g,' ')
  // The two providers have no common ordinal. Only a complete group
  // with one shared version can safely label identically named GPUs.
  const measured=new Map<string,number>()
  const drivers=new Map<string,string>()
  for(const g of cards){
    const name=normalized(g.name)
    measured.set(name,(measured.get(name)??0)+1)
  }
  for(const [name,count] of measured){
    const rows=list.filter(entry=>normalized(entry.name)===name)
    const versions=new Set(rows.map(entry=>text(entry.driver)))
    if(name&&rows.length===count&&versions.size===1)drivers.set(name,text(rows[0].driver))
  }
  const extra=list.filter(entry=>!drivers.has(normalized(entry.name)))
  const overlap=extra.some(entry=>measured.has(normalized(entry.name)))
  return <section className="spec-box spec-gpu">
    <h3><Gpu/>图形处理器{cards.length>0&&<small>{cards.length} 张</small>}
      {text(spec.gpuDriver)&&<span>驱动 {text(spec.gpuDriver)}</span>}</h3>
    {cards.map(g=><div className="spec-card" key={g.index}>
      <div className="spec-model"><small>GPU {g.index}</small><strong><bdi>{text(g.name)||'型号未提供'}</bdi></strong>
        <span>功耗上限 {positive(g.limit)?g.limit+' W':'—'}{!spec.gpuDriver&&drivers.get(normalized(g.name))&&' · 驱动 '+drivers.get(normalized(g.name))}</span></div>
      <div><h4>显存</h4><Memory total={g.totalMiB} used={g.usedMiB}/></div>
    </div>)}
    {extra.length>0&&(cards.length?<details className="spec-more spec-video">
      <summary><ChevronRight size={15}/>{overlap?'系统显示适配器':'其他显示适配器'} · {extra.length} 个</summary>
      <DisplayList items={extra}/>
    </details>:<DisplayList items={extra}/>)}
    {raw?.gpuIssue?<p>{raw.gpuIssue}</p>:!cards.length&&!extra.length&&<p>没有取得 GPU 信息</p>}
  </section>
}

function Storage({spec,data,local}:{spec:DeviceSpecs;data:DiskSnapshot;local:boolean}) {
  const disks=Array.isArray(spec.storage)?spec.storage.filter(d=>text(d?.name)).slice(0,64):[]
  return <section className="spec-box spec-storage">
    <div className="spec-storage-title"><h3><HardDrive/>磁盘</h3>{data.state!=='missing'&&<DiskSpace data={data}/>}</div>
    {disks.map((d,i)=><div className="spec-item" key={i}>
      <bdi>{text(d.name)}</bdi>
      <strong><bdi>{text(d.model)||'型号未提供'}</bdi></strong>
      {positive(d.totalMiB)&&<span>设备容量 {capacity(d.totalMiB)}</span>}
    </div>)}
    {!disks.length&&data.state==='missing'&&<p>未取得磁盘设备信息</p>}
    {data.sum?<details className="spec-more spec-volumes">
      <summary><ChevronRight size={15}/>{local?'固定卷':'挂载卷'}明细 · {data.volumes.length} 个卷
        {data.at!==undefined&&<time dateTime={new Date(data.at).toISOString()}>{new Date(data.at).toTimeString().slice(0,8)}</time>}</summary>
      <VolumeDetails data={data}/>
    </details>:data.state!=='missing'&&<VolumeDetails data={data}/>}
  </section>
}

function Adapters({raw,spec,local}:{raw:LiveReading;spec:DeviceSpecs;local:boolean}){
  const rates=Array.isArray(spec.links)?spec.links.filter(link=>text(link?.name)).slice(0,64):[]
  const names=new Set(rates.map(link=>link.name))
  const links:NonNullable<DeviceSpecs['links']>=[...rates]
  for(const nic of raw.interfaces??[]) {
    if(links.length>=64)break
    if(nic?.name&&!names.has(nic.name))links.push({name:nic.name})
  }
  return <section className="spec-box spec-network">
    <h3><Network/>网络接口{rates.some(n=>positive(n.speedMbps))&&<span>{local?'链路速率':'首次采样链路速率'}</span>}</h3>
    {links.map(({name,model,speedMbps},i)=><div key={i} className="spec-item">
      <bdi>{interfaceLabel(name,i)}</bdi>
      <strong><bdi>{text(model)}</bdi></strong>
      {positive(speedMbps)&&<span>{speedMbps>=1000?speedMbps/1000+' Gbps':speedMbps+' Mbps'}</span>}
    </div>)}
    {!links.length&&<p>{raw.denied?.includes('network')?'当前账号无权读取网卡。':'未取得网卡信息'}</p>}
  </section>
}

function remoteProblem(status?:string){
  switch(status){
    case 'lost':return 'SSH 连接已中断'
    case 'timeout':return '采样超时'
    case 'interrupted':return '采样中断'
    case 'invalid':return '采样格式异常'
    case 'unavailable':return '未能获取读数'
    default:return ''
  }
}

/** Always read the selected host's latest accepted sample, independent of
 * chart review, zoom, and any other host currently collecting in the background. */
export function DeviceInfo({name,local,feed,sampling,connected,running,busy,enabled,background,details,close,readInventory}:Props){
  const raw=feed?.frames.at(-1)?.raw
  const inventory=useInventory(local?readInventory:undefined)
  const loading=!!readInventory&&inventory===undefined
  const base=raw?.device??inventory?.system??{}
  // An empty fresh enumeration can mean an external device was removed.
  const spec=Array.isArray(inventory?.storage)?{...base,storage:inventory.storage}:base
  const storage=useMemo(()=>diskSnapshot(raw,enabled),[raw,enabled])
  const reason=remoteProblem(feed?.status)
  const live=connected&&!busy&&running&&feed?.status==='receiving'&&!feed.breakNext
  const delayed=useDelayed(!local&&live?feed:undefined,!background)
  const status=sampling||(!connected?(reason||'已断开'):busy?'正在切换刷新':reason||
    (delayed?'更新延迟':live?'采样中':running?'等待采样':raw||feed?.status==='paused'?'已暂停':'尚未刷新'))
  const date=raw?new Date(raw.at):undefined
  const platform=text(spec.os)||(local?'Windows':'Linux')
  const Icon=local?Monitor:Server
  return <Modal title="设备信息" className="device-info" width={760} onClose={close} footer={<>
    {details&&<button type="button" className="btn ghost sm" onClick={details}>采集详情</button>}
    {loading&&<small role="status">正在读取硬件规格…</small>}
    {(inventory===null||inventory?.partial)&&<small role="status" className="spec-partial">部分规格暂不可用</small>}
    <button type="button" className="btn primary sm" onClick={close}>完成</button>
  </>}>
    <div className="spec-header">
      <div className="spec-icon"><Icon size={23}/></div>
      <div className="spec-host"><strong><bdi>{name}</bdi></strong>
        <div className="spec-meta"><span>{platform}</span>{text(spec.arch)&&<span>{text(spec.arch)}</span>}
          {text(spec.kernel)&&<span>内核 {text(spec.kernel)}</span>}</div>
        {text(spec.board)&&<div className="spec-board">主板 <bdi>{text(spec.board)}</bdi></div>}
      </div>
      <div className="spec-stamp" data-live={live&&!delayed||undefined}><span>{status}</span>
        {date&&<time dateTime={date.toISOString()} title={date.toLocaleString('zh-CN')}>
          {!live||delayed?'最后样本 ':''}{date.toDateString()!==new Date().toDateString()?date.toLocaleDateString('zh-CN')+' ':''}
          {date.toTimeString().slice(0,8)}</time>}</div>
    </div>
    {raw||inventory?.system?<div className="spec-grid">
      <Processor raw={raw} spec={spec}/>
      <section className="spec-box spec-ram">
        <h3><MemoryStick/>系统内存</h3>
        {raw?.denied?.includes('mem')?<p>当前账号无权读取内存。</p>:
          !positive(raw?.memTotalMiB)?positive(spec.installedMiB)?
            <div className="spec-amounts"><b>{capacity(spec.installedMiB)}</b><span>已安装</span></div>:
            <p>暂无系统内存读数</p>:
          <Memory total={raw.memTotalMiB} used={raw.memUsedMiB} installed={spec.installedMiB}/>}
        <MemoryModules items={inventory?.modules}/>
      </section>
      <Graphics raw={raw} spec={spec} video={inventory?.video}/>
      <Storage spec={spec} data={storage} local={local}/>
      {raw&&<Adapters raw={raw} spec={spec} local={local}/>}
      {!raw&&<p className="spec-prompt">恢复本机采样后可查看实时占用和各卷可用空间。</p>}
    </div>:<div className="spec-empty">
      <strong>{loading?'正在读取设备信息…':'暂无设备读数'}</strong>
      {!loading&&<p>{!connected||feed?.status==='lost'?'重新连接并开启刷新后可查看硬件规格。':reason?'请打开采集详情查看状态，恢复采样后重试。':running?'正在等待这台主机的首个样本。':
        local?'在本机监控页恢复采样后，可查看硬件规格。':'在监控页开启这台主机的刷新后，可查看硬件规格。'}</p>}
    </div>}
  </Modal>
}
