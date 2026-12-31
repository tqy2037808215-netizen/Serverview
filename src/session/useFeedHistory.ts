import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { freshFor, type Feed } from '../live/feed'
import { FeedStore } from './feedStore'

const waitLimit=15_000
function remaining(feed:Feed) {
  return feed.waitingSince!==undefined ? waitLimit-(performance.now()-feed.waitingSince) : freshFor(feed)
}

/** Only a stalled foreground stream needs a timer to publish a status change. */
export function useDelayed(feed:Feed|undefined,active:boolean) {
  const [,recheck]=useState(0)
  const delayed=!!feed && (remaining(feed)??Infinity)<=0
  useEffect(()=>{
    if(!active||!feed||delayed)return
    let timer:number|undefined
    function check(){
      const left=remaining(feed!)
      if(left===undefined)return
      if(left<=0)recheck(n=>n+1)
      else timer=window.setTimeout(check,Math.ceil(left))
    }
    check()
    return ()=>clearTimeout(timer)
  },[active,feed,delayed])
  return delayed
}

export type LocalSampling = {
  phase:'away'|'paused'|'waiting'|'waitingTimeout'|'running'|'stale'|'ended'|'restarting'|'unconfirmed'
  label:string
  action:'pause'|'resume'|'retry'|'retryPause'
  actionLabel:string
  busy:boolean
}

function localSampling(feed:Feed|undefined,enabled:boolean,active:boolean,restarting:boolean,delayed:boolean):LocalSampling {
  if(restarting)return {phase:'restarting',label:'正在启动…',action:'retry',actionLabel:'正在启动…',busy:true}
  if(feed?.status==='unconfirmed')return enabled&&active
    ? {phase:'unconfirmed',label:'采样状态待确认',action:'retry',actionLabel:'重试采样',busy:false}
    : {phase:'unconfirmed',label:'暂停状态待确认',action:'retryPause',actionLabel:'重试暂停',busy:false}
  if(feed&&!['waiting','starting','receiving','paused','idle'].includes(feed.status))
    return {phase:'ended',label:'采样已停止',action:'retry',actionLabel:'重新采样',busy:false}
  if(!enabled||!active)return {phase:enabled?'away':'paused',label:enabled?'已自动暂停':'已暂停采样',
    action:'resume',actionLabel:'恢复本机采样',busy:false}
  if(feed?.status!=='receiving'||feed.breakNext||!feed.frames.length){
    if(feed?.waitingSince!==undefined&&delayed)
      return {phase:'waitingTimeout',label:'首帧延迟',action:'retry',actionLabel:'重试采样',busy:false}
    return {phase:'waiting',label:'等待首帧',action:'pause',actionLabel:'暂停本机采样',busy:false}
  }
  return {phase:delayed?'stale':'running',label:delayed?'更新延迟':'采样中',action:'pause',actionLabel:'暂停本机采样',busy:false}
}

export function useLocalSampling(feed:Feed|undefined,enabled:boolean,active:boolean,background:boolean,restarting:boolean) {
  const ready=enabled&&active&&(feed?.waitingSince!==undefined||feed?.status==='receiving'&&!feed.breakNext)
  const delayed=useDelayed(ready?feed:undefined,!background)
  return localSampling(feed,enabled,active,restarting,delayed)
}

export function useFeedHistory(multi:boolean,visible:string,details:string){
  const [store]=useState(()=>new FeedStore())
  const snapshot=useMemo(()=>store.select(multi,visible,details),[store,multi,visible,details])
  const view=useSyncExternalStore(store.subscribe,snapshot)
  return {view,feeds:view.feeds,getFeed:store.getFeed,setFeeds:store.setFeeds,
    visibility:(background:boolean)=>store.visibility(background,snapshot),update:store.update}
}
