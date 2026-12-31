import { clearFrameDetails, feedReducer, initial, type Feed, type Incoming } from '../live/feed'

type Feeds = Record<string,Feed>
type Snapshot = {feeds:Feeds;background:boolean}

function sameInventory(before:Feed|undefined,after:Feed){
  if(before?.status!=='receiving'||after.status!=='receiving'||before.id!==after.id||
     before.timeline!==after.timeline||before.hasProcessPanel!==after.hasProcessPanel)return false
  const left=before.frames.at(-1)?.raw?.gpus
  const right=after.frames.at(-1)?.raw?.gpus
  return !!left&&!!right&&left.length===right.length&&left.every((g,i)=>
    g.index===right[i].index&&g.name===right[i].name)
}

// Inactive panels stay mounted for selections and scroll position. Their
// view only needs the latest inventory, never a second full history or old
// process information. Local sampling has its own visibility policy.
function summary(id:string,feed:Feed):Feed{
  if(id==='local'||!feed.frames.length)return feed
  return {...feed,previous:undefined,frames:clearFrameDetails(feed.frames.slice(-1))}
}

export class FeedStore {
  private history:Feeds={}
  private panels:Feeds={}
  private published:Snapshot={feeds:this.history,background:false}
  private readonly subscribers=new Set<()=>void>()
  subscribe=(notify:()=>void)=>{
    this.subscribers.add(notify)
    return ()=>{this.subscribers.delete(notify)}
  }
  // Capture a stable selector per visible host / details pair. A panel
  // becoming visible needs the full record on the very first render, before
  // layout effects restore the scroll position of an expanded disk or NIC.
  select(multi:boolean,visible:string,details:string){
    if(!multi)return ()=>this.published
    let cache:Snapshot|undefined, panels:Feeds|undefined
    return ():Snapshot=>{
      const {feeds,background}=this.published
      if(cache&&cache.background===background&&panels===this.panels&&
        cache.feeds[visible]===feeds[visible]&&cache.feeds[details]===feeds[details])return cache
      panels=this.panels
      const view={...panels}
      if(feeds[visible])view[visible]=feeds[visible]
      if(feeds[details])view[details]=feeds[details]
      return cache={feeds:view,background}
    }
  }
  // Commands and revocations must observe the most recent accepted sample
  // even when the window is hidden and the UI snapshot is intentionally old.
  getFeed=(id:string):Feed|undefined=>this.history[id]
  private publish(background:boolean,sampleHost?:string,feeds=this.history){
    if(sampleHost){
      const next=this.history[sampleHost]
      if(sampleHost==='local'||!sameInventory(this.published.feeds[sampleHost],next)){
        this.panels={...this.panels,[sampleHost]:summary(sampleHost,next)}
      }
    }else{
      this.panels=Object.fromEntries(Object.entries(feeds).map(([id,feed])=>[id,summary(id,feed)]))
    }
    this.published={feeds,background}
    for(const notify of this.subscribers)notify()
  }
  setFeeds=(reduce:(prior:Feeds)=>Feeds,sampleHost?:string)=>{
    const before=this.history
    const next=reduce(before)
    if(next===before)return
    this.history=next
    // Explicit state changes (disconnect, privacy revocation, pause) must
    // always reach controls. Hidden readings accumulate without a replay queue.
    if(!this.published.background){this.publish(false,sampleHost);return}
    if(sampleHost)return
    // Pausing B from the tray must not expose A's accumulated readings.
    const frozen=this.published.feeds
    const changed:Feeds={}
    for(const id of Object.keys(next))changed[id]=before[id]===next[id]&&frozen[id]?frozen[id]:next[id]
    this.publish(true,undefined,changed)
  }
  update=(id:string,msg:Incoming)=>this.setFeeds(all=>{
    const next=feedReducer(all[id]||initial,msg)
    return next===all[id]?all:{...all,[id]:next}
  },msg.type==='sample'?id:undefined)
  visibility=(background:boolean,snapshot=()=>this.published)=>{
    if(this.published.background===background)return
    // Keep only what was on screen, avoiding a second one-hour history
    // for every inactive server while the window is in the tray.
    this.publish(background,undefined,background?snapshot().feeds:this.history)
  }
}
