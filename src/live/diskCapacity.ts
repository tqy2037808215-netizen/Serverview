import type { LiveReading, MountStatus } from './types'

type Amounts = {usedMiB:number; availableMiB:number; totalMiB:number}
type Volume = Amounts & { name:string; aliases:string[] }
type VolumeState = MountStatus|'off'|'missing'
export type DiskSnapshot = {
  state:VolumeState
  volumes:Volume[]
  at?:number
  stale?:boolean
  sum?:Amounts
}
type Reading = Pick<LiveReading,'at'|'mounts'|'mountStatus'>

// Use the same unit on both sides of a ratio where possible, but never round
// a non-zero amount of remaining space down to a convincing zero.
export function capacity(mib?:number|null){
  if(typeof mib!=='number'||!Number.isFinite(mib)||mib<0)return '—'
  if(!mib)return '0 GiB'
  let value=mib, i=2
  const units=['B','KiB','MiB','GiB','TiB','PiB','EiB']
  while(value>=1024&&i<units.length-1){value/=1024;i++}
  while(value<1&&i>0){value*=1024;i--}
  const precision=value<10?2:1
  const number=+(value.toFixed(precision))
  if(number===1024&&i<units.length-1)return '1 '+units[i+1]
  return (number||'<0.01')+' '+units[i]
}
export function capacityPair(first:number,total:number){
  const [n,unit]=capacity(first).split(' ')
  const right=capacity(total)
  return (first===0||right.endsWith(' '+unit)?n:n+' '+unit)+' / '+right
}
export function reserved(volume:Amounts){
  return Math.max(0,volume.totalMiB-volume.availableMiB-volume.usedMiB)
}

const valid=(n:unknown):n is number=>typeof n==='number'&&Number.isFinite(n)&&n>=0&&n<=Number.MAX_SAFE_INTEGER
function empty(state:VolumeState):DiskSnapshot {return {state,volumes:[]}}
/** Volume identity is scoped to a single host sample. Equal amounts do not
 * identify a disk, and path aliases must not multiply its capacity. */
export function diskSnapshot(raw?:Reading,enabled=true):DiskSnapshot {
  if(!enabled)return empty('off')
  if(!raw)return empty('missing')
  const {mounts,mountStatus}=raw
  if(mountStatus==='denied'||mountStatus==='unavailable')return empty(mountStatus)
  if(!Array.isArray(mounts)||!mounts.length)return empty(mountStatus==='partial'?'partial':'unavailable')
  let partial=mountStatus==='partial'
  const groups=new Map<string,Volume>()
  const paths=new Map<string,string>()
  const conflicts=new Set<string>()
  let at:number|undefined
  for(const m of mounts){
    if(!m||typeof m.name!=='string'||!m.name.trim()||!Number.isSafeInteger(m.at)||m.at<0||
      m.at>8.64e15||m.at-raw.at>20_000||!valid(m.usedMiB)||!valid(m.totalMiB)||!m.totalMiB||
      !valid(m.availableMiB)||m.usedMiB+m.availableMiB>m.totalMiB+1e-6){
      partial=true
      continue
    }
    // Never combine amounts captured in different snapshot generations.
    if(at!==undefined&&at!==m.at){partial=true;continue}
    at=m.at
    const id=typeof m.volumeId==='string'&&m.volumeId?'id:'+m.volumeId:'path:'+m.name
    const known=paths.get(m.name)
    if(known&&known!==id){conflicts.add(known);conflicts.add(id);continue}
    paths.set(m.name,id)
    const group=groups.get(id)
    if(group){
      if(!known)group.aliases.push(m.name)
      if(group.totalMiB!==m.totalMiB||group.usedMiB!==m.usedMiB||group.availableMiB!==m.availableMiB)conflicts.add(id)
    }else{
      groups.set(id,{name:m.name,aliases:[],totalMiB:m.totalMiB,usedMiB:m.usedMiB,availableMiB:m.availableMiB})
    }
  }
  // A path reused by another device, or inconsistent readings of one
  // volume, cannot contribute a trustworthy amount to the total.
  for(const id of conflicts)groups.delete(id)
  if(conflicts.size)partial=true
  if(!groups.size||at===undefined)return empty(conflicts.size?'partial':'unavailable')
  const volumes=Array.from(groups.values())
  const sum={totalMiB:0,availableMiB:0,usedMiB:0}
  for(const v of volumes){
    sum.usedMiB+=v.usedMiB
    sum.availableMiB+=v.availableMiB
    sum.totalMiB+=v.totalMiB
  }
  if(!valid(sum.totalMiB))return empty('unavailable')
  return {state:partial?'partial':'ok',volumes,at,stale:raw.at-at>45_000,sum}
}
