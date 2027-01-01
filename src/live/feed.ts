import { readLinux, type LinuxBaseline } from './linux'
import type { LinuxFrame, LiveReading } from './types'
import type { ChartPoint } from '../monitor/series'
import { STEP } from '../monitor/scale'

const INTERVAL = 5000
const historyLimit = 721
export type Frame = ChartPoint & { raw?: LiveReading }
type SampleClock = {wall:number; monotonic:number}
export const sampleClock = ():SampleClock => ({wall:Date.now(),monotonic:performance.now()})
export function clockRolledBack(before:SampleClock,now:SampleClock) {
  return now.monotonic>=before.monotonic &&
    now.wall-before.wall < now.monotonic-before.monotonic-1000
}
export type Feed = {
  id: number
  /** Chart identity outlives deliberate pauses, but never a new connection. */
  viewId?: number
  breakNext?: boolean
  /** Retain the process panel's state across unavailable frames, never its rows. */
  hasProcessPanel?: boolean
  kind: 'local' | 'ssh'
  period: number
  startedAt: number
  seq: number
  /** Clock pair on receipt of the latest accepted reading, never a rejected packet. */
  received?: SampleClock
  /** Clock anchor while the first observation is still in flight. */
  opened?: SampleClock
  /** The local reader starts a fresh wait after an explicit activation. */
  waitingSince?: number
  /** A clock correction ends any in-progress inspection of the old timeline. */
  timeline?: number
  status: string
  frames: Frame[]
  previous?: LinuxBaseline
}
export const initial: Feed = {
  id:0, kind:'local', startedAt:0, seq:0, period:INTERVAL, frames:[], status:'waiting',
}

/** Keep any delay incurred before delivery, then age with a monotonic clock.
 * Wall time can expire a snapshot on resume but cannot extend its lifetime. */
export function freshFor(feed:Feed,now=sampleClock()) {
  const at=feed.frames.at(-1)?.raw?.at
  if(at===undefined)return undefined
  const arrival=feed.received
  const age=arrival ? Math.max(0,arrival.wall-at)+Math.max(0,now.monotonic-arrival.monotonic) : 0
  return Math.max(14000,feed.period*2.4)-Math.max(age,now.wall-at)
}
export const good = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)
// Kernel interface names can contain the actual hardware address (enx…).
// Keep raw names for matching counters only, never as the fallback label.
export function interfaceLabel(value:unknown,index:number){
  return typeof value==='string'&&value.trim()&&
    !/(?:[a-f\d]{2}[:-]?){5}[a-f\d]{2}|(?:[a-f\d]{4}\.){2}[a-f\d]{4}|[\p{Cc}\p{Cf}]/iu.test(value)?value:'网卡 '+(index+1)
}
const validTime = (ms:number) => Number.isSafeInteger(ms) && ms>=0 && ms<=8.64e15
export const gib = (n?: number | null) => good(n) ? n / 1024 : null
const mb = (n: number | null) => good(n) ? n / 1000000 : null

function toChart(raw: LiveReading): Frame {
  const gpu: NonNullable<ChartPoint['gpu']> = []
  for (const g of raw.gpus) {
    if (Number.isInteger(g.index) && g.index >= 0 && g.index <= 65535) {
      gpu[g.index] = { util: g.util, used: gib(g.usedMiB),temp:g.temp,power:g.power }
    }
  }
  return {
    raw, tick: raw.at / STEP, reason:'ok', gpu,
    sys:{ cpu:raw.cpu, mem:gib(raw.memUsedMiB), read:mb(raw.readBps), write:mb(raw.writeBps), rx:mb(raw.rxBps), tx:mb(raw.txBps) },
  }
}

type Start = {type:'start'; id:number; kind:Feed['kind']; at:number; period?:number}
type Payload = {type:'sample'; id:number; seq:number; reading:LinuxFrame|LiveReading}
type End = {type:'end'; id:number; status:string}
export type Incoming = Start|Payload|End

/** Freeze the last observed values. A local reader resumes in the same
 * generation, whereas each remote activation receives its own stream id. */
export function pauseFeed(feed:Feed):Feed {
  if (!['starting','receiving','waiting','unconfirmed'].includes(feed.status)) return feed
  return {...feed, status:feed.kind==='ssh'?'paused':'starting', waitingSince:undefined,
    previous:undefined, breakNext:!!feed.frames.length}
}

/** The Windows sampler normally drops its baselines when demand changes.
 * Also fence delayed packets, missed sequences and in-stream clock changes. */
function instantaneous(raw:LiveReading):LiveReading {
  return {...raw,cpu:null,cores:raw.cores?.map(()=>null),readBps:null,writeBps:null,rxBps:null,txBps:null,
    disks:raw.disks?.map(row=>({...row,readBps:null,writeBps:null})),
    interfaces:raw.interfaces?.map(row=>({...row,rxBps:null,txBps:null}))}
}

/** Mount snapshots arrive less frequently than utilization samples. Share
 * only identical values from the same stream, including their timestamps. */
function shareSnapshots(point:LiveReading,last?:LiveReading):LiveReading {
  if(!last)return point
  const mounts=last.mounts
  const sameMounts=mounts&&last.mountStatus===point.mountStatus&&point.mounts?.length===mounts.length&&point.mounts.every((value,index)=>{
    const prior=mounts[index]
    return value.volumeId===prior.volumeId&&value.name===prior.name&&value.at===prior.at&&value.usedMiB===prior.usedMiB&&
      value.totalMiB===prior.totalMiB&&value.availableMiB===prior.availableMiB
  })
  const cores=last.cores
  const sameCores=cores&&point.cores?.length===cores.length&&point.cores.every((v,i)=>v===cores[i])
  return sameMounts||sameCores?{...point,mounts:sameMounts?mounts:point.mounts,cores:sameCores?cores:point.cores}:point
}

export function feedReducer(feed: Feed, event: Incoming, now=sampleClock()): Feed {
  if (!event || typeof event !== 'object' || !Number.isSafeInteger(event.id)) return feed
  if (event.type === 'start') {
    if (event.id <= feed.id || !['local','ssh'].includes(event.kind) || !validTime(event.at)) return feed
    const period=good(event.period)&&event.period>=1000&&event.period<=60000 ? event.period : INTERVAL
    if (feed.kind==='ssh'&&event.kind==='ssh'&&(feed.status==='paused'||feed.breakNext)&&feed.frames.length){
      return {...feed,id:event.id,viewId:feed.viewId??feed.id,seq:0,period,startedAt:event.at,
        previous:undefined,breakNext:true,status:'starting'}
    }
    return { ...initial, id:event.id, kind:event.kind, period,
      startedAt:event.at, opened:now, status:'starting', waitingSince:event.kind==='local'?now.monotonic:undefined }
  }
  if (event.type === 'end' && !feed.id) return { ...feed, id:event.id, status:event.status }
  if (event.id !== feed.id || !['starting','receiving'].includes(feed.status) &&
    !(feed.kind==='local'&&feed.status==='unconfirmed')) return feed
  if (event.type === 'end') return event.status==='paused'?pauseFeed(feed):{ ...feed, previous:undefined,waitingSince:undefined,status:event.status }
  if (event.type !== 'sample' || !Number.isSafeInteger(event.seq) || event.seq <= feed.seq) return feed
  try {
    const reading = event.reading
    if (!reading || !validTime(reading.at)) return feed
    const priorTime = feed.frames.at(-1)?.raw
    // Both transports timestamp on this computer. A backwards packet alone
    // is not evidence of a wall-clock correction. Check the independent
    // renderer clocks and require an observation on the new timeline.
    // An SSH refresh may take up to 18 seconds. Allow a small amount of
    // delivery and timer skew, but reject queued frames from the old clock.
    // Before the first sample the stream start is our only clock anchor.
    const previousClock=feed.received??feed.opened
    const future=now.wall+250
    const shifted=!!previousClock&&clockRolledBack(previousClock,now) || !feed.received&&feed.startedAt>future
    if(reading.at>future&&(feed.timeline||shifted||reading.at-now.wall>20_000))return feed
    const corrected=shifted && now.wall-reading.at<=20_000 &&
      (!previousClock||now.wall<previousClock.wall||!priorTime||reading.at>priorTime.at)
    const resumed=feed.kind==='ssh' && feed.breakNext && !feed.seq && priorTime &&
      reading.at < priorTime.at && feed.startedAt < priorTime.at && reading.at >= feed.startedAt
    const resetClock=!!(resumed||corrected)
    const last = resetClock ? undefined : priorTime
    if (last && reading.at <= last.at) return feed
    const remote = feed.kind === 'ssh'
    if (remote !== ('gpu' in reading)) return feed
    const interrupted = last && (feed.breakNext || reading.at - last.at > feed.period * 1.8 || event.seq > feed.seq + 1)
    const decoded = 'gpu' in reading ? readLinux(reading, interrupted||resetClock ? undefined : feed.previous) :
      {point:interrupted||resetClock?instantaneous(reading):reading,previous:undefined}
    const {previous}=decoded
    let point=decoded.point
    // An unusable optional volume block must not discard the rest of a sample.
    if(point.mounts!==undefined && (!Array.isArray(point.mounts)||point.mounts.some(m=>!m||typeof m!=='object'))){
      const mounts=Array.isArray(point.mounts)?point.mounts.filter(m=>m&&typeof m==='object'):[]
      point={...point,mounts,mountStatus:point.mountStatus==='denied'?'denied':mounts.length?'partial':'unavailable'}
    }
    // Process and mount caches refresh independently every 30 seconds.
    // A snapshot dated after the corrected system time belongs to the old
    // timeline. Do not render it or offer operations on its stale grants.
    if(resetClock||feed.timeline){
      if(point.processes&&point.processes.at>future)point={...point,processes:undefined}
      if(point.mounts?.some(m=>m.at>future))point={...point,mounts:undefined,mountStatus:undefined}
    }
    if (!Array.isArray(point.gpus)) return feed
    const count = interrupted && last
      ? Math.min(historyLimit-1, Math.max(1, Math.round((point.at-last.at)/feed.period)-1)) : 0
    const keep = historyLimit-1-count
    const frames = resetClock || !keep ? [] : feed.frames.slice(-keep)
    // Keep only the latest process list. Neither the history nor /proc
    // counter baselines need prior user names, PIDs or process names.
    const prior=frames.at(-1)
    // Device information always belongs to the latest reading, even while inspecting history.
    if(prior?.raw?.processes||prior?.raw?.device)frames[frames.length-1]={...prior,raw:{...prior.raw,processes:undefined,device:undefined}}
    if (count && last) {
      for (let k=count;k>0;k--) {
        frames.push({tick:(point.at - k*(point.at-last.at)/(count+1))/STEP,reason:'missing',gpu:null,sys:null})
      }
    }
    frames.push(toChart(shareSnapshots(point,interrupted?undefined:last)))
    return { ...feed, seq:event.seq, received:now, opened:undefined,waitingSince:undefined, breakNext:false, viewId:resetClock?feed.id:feed.viewId,
      timeline:resetClock?(feed.timeline??0)+1:feed.timeline,
      hasProcessPanel:!!feed.hasProcessPanel||!!point.gpus.length&&!!point.processes,
      frames, status:'receiving', previous }
  } catch {
    return { ...feed, previous:undefined }
  }
}

export function windowed(frames: Frame[], count: number): Frame[] {
  if (!frames.length) return []
  const start = frames[frames.length - 1].tick - (count - 1) * INTERVAL / STEP
  // Timestamps are strictly increasing, even across inserted gaps.
  let lo=0,hi=frames.length-1
  while(lo<hi){
    const mid=(lo+hi)>>>1
    if(frames[mid].tick<start)lo=mid+1
    else hi=mid
  }
  const visible = frames.slice(lo)
  // A locked chart can outlive many process polls. Keep the latest process
  // snapshot in the live feed only, never in a dragged/locked chart window.
  const last=visible.at(-1)
  if(last?.raw?.processes)visible[visible.length-1]={...last,raw:{...last.raw,processes:undefined}}
  if (visible[0].tick > start) visible.unshift({tick:start,reason:'missing',sys:null,gpu:null,padding:true})
  return visible
}

/** Switching off the optional collector must also remove data from the
 * retained reading window, its previous counter sample and locked plots. */
export function clearFrameDetails(frames:Frame[]) {
  return frames.map(frame => frame.raw?.mounts||frame.raw?.mountStatus||frame.raw?.processes
    ? {...frame,raw:{...frame.raw,mounts:undefined,mountStatus:undefined,processes:undefined}}:frame)
}
export function clearFeedDetails(feed:Feed):Feed {
  return {...feed,hasProcessPanel:false,frames:clearFrameDetails(feed.frames)}
}
