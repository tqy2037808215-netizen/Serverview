import { memo, useEffect, useState } from 'react'
import { ChevronRight, Cpu, Gpu, HardDrive, MemoryStick, Monitor, Network, Server } from 'lucide-react'
import { Modal } from '../ui'
import { capacity, diskSnapshot, type DiskSnapshot } from '../live/diskCapacity'
import { good, interfaceLabel, type Feed } from '../live/feed'
import type { DeviceSpecs, LiveReading } from '../live/types'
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
  feed?:Feed
  details?:()=>void
  close:()=>void
}

function positive(n:unknown):n is number {return good(n)&&n>0&&n<=Number.MAX_SAFE_INTEGER}
function count(n:unknown):n is number {return positive(n)&&Number.isSafeInteger(n)}

// Device strings can come from third-party drivers and SSH output. Omit
// identifiers and paths here as well as at the native provider boundary.
function text(value:unknown) {
  if(typeof value!=='string'||value.length>256||/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value))return ''
  const s=value.trim()
  if(/\\|(^|[\s=:])\/|\S@\S|(?:\d{1,3}\.){3}\d{1,3}\b|(?:[a-f\d]{0,4}:){2,}|\b(?:serial|uuid|token|password)\b/i.test(s))return ''
  if(/[a-f\d]{12}|(?:[a-f\d]{2}[-:]){5}[a-f\d]{2}|(?:[a-f\d]{4}\.){2}[a-f\d]{4}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}/i.test(s))return ''
  return s
}
function driverVersion(value:unknown){
  return typeof value==='string'&&/^\d{1,5}(?:\.\d{1,5}){1,4}$/.test(value)?value:''
}
function gpuMessage(value:unknown){
  if(typeof value!=='string')return ''
  if(value.includes('权限')||value.includes('无权'))return '当前账号无权读取 GPU 规格'
  if(value.includes('nvidia-smi'))return '未找到 nvidia-smi'
  if(value.includes('驱动'))return '未取得 NVIDIA 驱动信息'
  return ''
}

type VolumeInfo={state:DiskSnapshot['state'];totalMiB?:number}
function volumeInfo(raw:LiveReading,enabled:boolean):VolumeInfo{
  // The card never holds mount names, aliases, process rows or usage history.
  const {state,sum}=diskSnapshot(raw,enabled)
  return {state,totalMiB:sum?.totalMiB}
}
function project(raw:LiveReading,enabled:boolean){
  const cards=raw.gpus.map(({index,name,totalMiB,limit})=>({index,name:text(name),totalMiB,limit}))
    .sort((a,b)=>a.index-b.index)
  const system=raw.device
  const links=Array.isArray(system?.links)?system.links.filter(n=>text(n?.name)).slice(0,64):[]
  const names=new Set(links.map(n=>n.name))
  for(const nic of raw.interfaces??[]){
    if(links.length>=64)break
    if(nic?.name&&!names.has(nic.name))links.push({name:interfaceLabel(text(nic.name),links.length)})
  }
  return {
    cards,system,links,volumes:volumeInfo(raw,enabled),gpuIssue:gpuMessage(raw.gpuIssue),
    threads:raw.coreIds?.length||raw.cores?.length,memTotalMiB:raw.memTotalMiB,
    memoryDenied:raw.denied?.includes('mem'),networkDenied:raw.denied?.includes('network'),
  }
}
type Snapshot=ReturnType<typeof project>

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

function Processor({spec,snapshot}:{spec:DeviceSpecs;snapshot?:Snapshot}){
  const threads=count(spec.threads)?spec.threads:snapshot?.threads
  const cores=count(spec.physicalCores)&&(!threads||spec.physicalCores<=threads)?spec.physicalCores:undefined
  return <section className="spec-box spec-cpu">
    <h3><Cpu/>处理器</h3>
    <strong>{text(spec.cpu)||'型号未提供'}</strong>
    <div className="spec-meta">
      {count(spec.sockets)&&spec.sockets<=(cores||threads||Infinity)&&<span>{spec.sockets} 颗 CPU</span>}
      {cores&&<span>{cores} 核</span>}
      {count(threads)&&<span>{threads} 线程</span>}
    </div>
  </section>
}

function Memory({spec,snapshot,modules}:{spec:DeviceSpecs;snapshot?:Snapshot;modules?:LocalInventory['modules']}){
  const installed=positive(spec.installedMiB)
  const total=installed?spec.installedMiB:!snapshot?.memoryDenied?snapshot?.memTotalMiB:undefined
  const groups=new Map<string,number>()
  if(Array.isArray(modules))for(const part of modules.slice(0,256)){
    if(!positive(part?.totalMiB))continue
    const label=[text(part.kind),capacity(part.totalMiB)].filter(Boolean).join(' ')
    groups.set(label,(groups.get(label)??0)+1)
  }
  return <section className="spec-box spec-ram">
    <h3><MemoryStick/>内存</h3>
    {positive(total)?<div className="spec-amount"><strong>{capacity(total)}</strong>
      <span>{installed?'已安装':'系统识别容量'}</span></div>:
      <p>{snapshot?.memoryDenied?'当前账号无权读取内存容量':'总容量未提供'}</p>}
    {!!groups.size&&<div className="spec-meta spec-modules">
      {Array.from(groups,([label,n])=><span key={label}>{label} × {n} 条</span>)}
    </div>}
  </section>
}

function DisplayList({items}:{items:NonNullable<LocalInventory['video']>}){
  return items.map((entry,i)=><div key={i} className="spec-item">
    <strong><bdi>{text(entry.name)}</bdi></strong>
    {driverVersion(entry.driver)&&<span>驱动 {driverVersion(entry.driver)}</span>}
  </div>)
}

function Graphics({spec,snapshot,video}:{spec:DeviceSpecs;snapshot?:Snapshot;video?:LocalInventory['video']}){
  const cards=snapshot?.cards??[]
  const list=Array.isArray(video)?video.slice(0,64).filter(item=>text(item?.name)):[]
  const normalized=(value:string)=>text(value).toLowerCase().replace(/\s+/g,' ')
  // Match driver versions only when both providers agree on the count
  // and version of every adapter of this model.
  const measured=new Map<string,number>()
  const drivers=new Map<string,string>()
  for(const g of cards){
    const name=normalized(g.name)
    measured.set(name,(measured.get(name)??0)+1)
  }
  for(const [name,n] of measured){
    const rows=list.filter(entry=>normalized(entry.name)===name)
    const versions=new Set(rows.map(entry=>driverVersion(entry.driver)))
    if(name&&rows.length===n&&versions.size===1)drivers.set(name,driverVersion(rows[0].driver))
  }
  const extra=list.filter(entry=>!drivers.has(normalized(entry.name)))
  const overlap=extra.some(entry=>measured.has(normalized(entry.name)))
  const driver=driverVersion(spec.gpuDriver)
  return <section className="spec-box spec-gpu">
    <h3><Gpu/>图形处理器{cards.length>0&&<small>{cards.length} 张</small>}
      {driver&&<span>驱动 {driver}</span>}</h3>
    {cards.map(g=>{
      const version=!driver&&drivers.get(normalized(g.name))
      return <div className="spec-card" key={g.index}>
        <div className="spec-model"><small>GPU {g.index}</small><strong><bdi>{g.name||'型号未提供'}</bdi></strong>
          {version&&<span>驱动 {version}</span>}</div>
        <div className="spec-metric"><span>显存容量</span><strong>{positive(g.totalMiB)?capacity(g.totalMiB):'—'}</strong></div>
        <div className="spec-metric"><span>功耗上限</span><strong>{positive(g.limit)?g.limit+' W':'—'}</strong></div>
      </div>
    })}
    {extra.length>0&&(cards.length?<details className="spec-more spec-video">
      <summary><ChevronRight size={15}/>{overlap?'系统显示适配器':'其他显示适配器'} · {extra.length} 个</summary>
      <DisplayList items={extra}/>
    </details>:<DisplayList items={extra}/>)}
    {snapshot?.gpuIssue?<p>{snapshot.gpuIssue}</p>:!cards.length&&!extra.length&&<p>未取得图形处理器规格</p>}
  </section>
}

function Storage({spec,volumes}:{spec:DeviceSpecs;volumes?:VolumeInfo}){
  const disks=Array.isArray(spec.storage)?spec.storage.filter(d=>text(d?.name)).slice(0,64):[]
  const physical=disks.some(d=>positive(d.totalMiB))
  return <section className="spec-box spec-storage">
    <h3><HardDrive/>磁盘{physical&&<span>整盘容量</span>}</h3>
    {disks.map((d,i)=><div className="spec-item" key={i}>
      <bdi>{text(d.name)}</bdi>
      <strong><bdi>{text(d.model)||'型号未提供'}</bdi></strong>
      <span>{positive(d.totalMiB)?capacity(d.totalMiB):'—'}</span>
    </div>)}
    {!physical&&(positive(volumes?.totalMiB)?<p className="spec-fallback">
      整盘容量未提供。{volumes.state==='partial'?'部分卷总容量':'已识别卷总容量'} {capacity(volumes.totalMiB)}
    </p>:<p>{volumes?.state==='denied'?'当前账号无权读取卷容量':
      volumes?.state==='off'?'未取得整盘容量，卷容量明细已关闭。':'未取得磁盘设备信息'}</p>)}
  </section>
}

function Adapters({snapshot}:{snapshot:Snapshot}){
  const {links,networkDenied}=snapshot
  return <section className="spec-box spec-network">
    <h3><Network/>网络接口{links.some(n=>positive(n.speedMbps))&&<span title="系统报告的协商速率，不代表硬件理论上限">协商速率</span>}</h3>
    {links.map(({name,model,speedMbps},i)=><div key={i} className="spec-item">
      <bdi>{interfaceLabel(text(name),i)}</bdi>
      {text(model)&&<strong><bdi>{text(model)}</bdi></strong>}
      <span>{positive(speedMbps)?speedMbps>=1000?speedMbps/1000+' Gbps':speedMbps+' Mbps':'—'}</span>
    </div>)}
    {!links.length&&<p>{networkDenied?'当前账号无权读取网卡':'未取得网卡信息'}</p>}
  </section>
}

type Facts={snapshot?:Snapshot;inventory?:LocalInventory|null;local:boolean;name:string;empty?:string;loading:boolean}
const Specifications=memo(function Specifications({snapshot,inventory,local,name,empty,loading}:Facts){
  // An incomplete first frame must not mask independently reported CPU
  // topology or installed memory from this same local inventory request.
  const base=local&&inventory?.system?{...inventory.system,...snapshot?.system}:snapshot?.system??{}
  const spec=Array.isArray(inventory?.storage)?{...base,storage:inventory.storage}:base
  const Icon=local?Monitor:Server
  return <>
    <div className="spec-header">
      <div className="spec-icon"><Icon size={22}/></div>
      <div className="spec-host">
        <strong><bdi>{text(name)||(local?'本机':'远程主机')}</bdi></strong>
        <div className="spec-meta"><span>{text(spec.os)||(local?'Windows':'Linux')}</span>
          {text(spec.arch)&&<span>{text(spec.arch)}</span>}
          {text(spec.kernel)&&<span>内核 {text(spec.kernel)}</span>}</div>
        {text(spec.board)&&<div className="spec-board">主板 <bdi>{text(spec.board)}</bdi></div>}
      </div>
    </div>
    {snapshot||inventory?.system?<div className="spec-grid">
      <Processor spec={spec} snapshot={snapshot}/>
      <Memory spec={spec} snapshot={snapshot} modules={inventory?.modules}/>
      <Graphics spec={spec} snapshot={snapshot} video={inventory?.video}/>
      <Storage spec={spec} volumes={snapshot?.volumes}/>
      {snapshot&&<Adapters snapshot={snapshot}/>}
    </div>:<div className="spec-empty">
      <strong>{loading?'正在读取设备信息…':'暂无设备信息'}</strong>
      {!loading&&<p>{empty}</p>}
    </div>}
  </>
})

function waitingMessage(feed:Feed|undefined,local:boolean,connected:boolean,active:boolean){
  if(local)return '请在本机监控页开启监控后再查看。'
  if(!connected||feed?.status==='lost')return '连接已断开，请重新连接后查看。'
  if(feed?.status==='timeout')return '读取超时，请在监控页重试。'
  if(feed&&['interrupted','invalid','unavailable'].includes(feed.status))return '未取得硬件规格，请在监控页重试。'
  return active?'正在等待这台主机返回硬件规格。':'请在监控页开启这台主机的刷新后再查看。'
}

/** The parent keys the dialog by host. Capture only its static fields on
 * opening (or on first receipt) and drop optional volume data on revocation. */
export function DeviceInfo({name,local,feed,connected,running,busy,enabled,details,close,readInventory}:Props){
  const raw=feed?.frames.at(-1)?.raw
  const [snapshot,save]=useState(()=>raw?project(raw,enabled):undefined)
  if(!snapshot&&raw)save(project(raw,enabled))
  if(snapshot&&!feed)save(undefined)
  const revoked=!enabled?'off':raw?.mountStatus==='denied'?'denied':undefined
  if(revoked&&snapshot&&snapshot.volumes.state!==revoked)save({...snapshot,volumes:{state:revoked}})
  const inventory=useInventory(local?readInventory:undefined)
  const loading=!!readInventory&&inventory===undefined
  const empty=snapshot||inventory?.system?undefined:waitingMessage(feed,local,connected,busy||running)
  return <Modal title="设备信息" className="device-info" width={754} onClose={close} footer={<>
    {empty&&!loading&&details&&<button type="button" className="btn ghost sm" onClick={details}>采集详情</button>}
    {loading&&<small role="status">正在读取硬件规格…</small>}
    {(inventory===null||inventory?.partial)&&<small role="status" className="spec-partial">部分规格暂不可用</small>}
    <button type="button" className="btn primary sm" onClick={close}>完成</button>
  </>}>
    <Specifications local={local} name={name} snapshot={snapshot} inventory={inventory} empty={empty} loading={loading}/>
  </Modal>
}
