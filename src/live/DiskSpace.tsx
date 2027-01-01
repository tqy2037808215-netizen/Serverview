import { capacity, capacityPair, reserved, type DiskSnapshot } from './diskCapacity'
import './disk.css'

type Size = NonNullable<DiskSnapshot['sum']>
const messages = {
  off:['容量采集已关闭','在「采集详情」中开启「GPU 进程与挂载点」后，从下一轮刷新开始采集容量。'],
  denied:['容量无权限','当前账号无权读取磁盘容量。'],
  missing:['容量 —','此时刻没有磁盘容量样本。'],
  unavailable:['容量 —','本次未取得可用的磁盘容量。'],
  partial:['容量不完整','未取得可汇总的磁盘容量。'],
  ok:['容量 —','未找到可统计的卷。'],
}

function details(data:DiskSnapshot) {
  const {sum,state,volumes,at,stale}=data
  if(!sum)return messages[state][1]
  return [
    state==='partial'?'部分卷未计入':volumes.length?'共 '+volumes.length+' 个卷':'',
    '可用 '+capacity(sum.availableMiB),'总容量 '+capacity(sum.totalMiB),'已用 '+capacity(sum.usedMiB),
    reserved(sum)>0?'保留或受限 '+capacity(reserved(sum)):'',
    at!==undefined?(stale?'上次容量快照 ':'容量更新于 ')+new Date(at).toTimeString().slice(0,8):'',
  ].filter(Boolean).join('，')
}

function Usage({size,detail=false}:{size:Size;detail?:boolean}){
  const fixed=reserved(size)
  const Meter=detail?'div':'span'
  return <Meter className={'disk-meter'+(detail?' lv-disk-bar':'')} aria-hidden="true">
    <i style={{width:size.usedMiB*100/size.totalMiB+'%'}}/>
    {fixed>0&&<i className="disk-reserved" style={{width:fixed*100/size.totalMiB+'%'}}/>}
  </Meter>
}

export function DiskSpace({data}:{data:DiskSnapshot}){
  const {sum,state,stale}=data
  const note=details(data)
  if(!sum)return <span title={note} className="disk-summary disk-no-space" data-state={state}>{messages[state][0]}</span>
  const available=capacity(sum.availableMiB)
  const total=capacity(sum.totalMiB)
  const [n,unit]=available.split(' ')
  return <span className="disk-summary" data-state={state} data-full={!sum.availableMiB||undefined} title={note} aria-label={note}>
    <span className="disk-total">
      <span className="disk-lead">{state==='partial'?(stale?'上次部分可用':'部分可用'):stale?'上次可用':'合计可用'}</span>
      <b>{n}{sum.availableMiB>0&&!total.endsWith(' '+unit)&&' '+unit}</b>
      <span className="disk-of">/ {total}</span>
    </span>
    <Usage size={sum}/>
  </span>
}

export function VolumeDetails({data}:{data:DiskSnapshot}){
  const {sum,state,at,volumes,stale}=data
  return <div className="lv-volumes disk-volumes">
    <h3>磁盘容量{at!==undefined&&<time dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString('zh-CN')}>
      {stale?'上次快照':'更新于'} {new Date(at).toTimeString().slice(0,8)}</time>}</h3>
    {sum?<><div className="disk-totals">
      <span>{volumes.length} 个卷</span>
      <span>已用 <b>{capacity(sum.usedMiB)}</b></span>
      <span>可用 <b>{capacity(sum.availableMiB)}</b></span>
      <span>总计 <b>{capacity(sum.totalMiB)}</b></span>
    </div>
    {state==='partial'&&<p className="disk-caution">部分卷未能统计，以下仅汇总可读取的容量。</p>}
    <div className="disk-volume-list">
      {volumes.map(v=><div className="lv-volume" key={v.name} data-full={!v.availableMiB||undefined}>
        <div><b title={v.name}><bdi>{v.name}</bdi></b><small>已用 <span>{capacityPair(v.usedMiB,v.totalMiB)}</span></small></div>
        {v.aliases.length>0&&<small className="disk-alias">同卷路径 {v.aliases.map(name=><bdi key={name}>{name}</bdi>)}</small>}
        <Usage size={v} detail/>
        <span>可用 {capacity(v.availableMiB)}</span>
        {reserved(v)>0&&<span className="disk-reserve-label">保留或受限 {capacity(reserved(v))}</span>}
      </div>)}
    </div>
    <p className="disk-note">按当前账号可用空间统计，同一卷只计一次，不含网络共享。</p></>:<p className="disk-note">{messages[state][1]}</p>}
  </div>
}
