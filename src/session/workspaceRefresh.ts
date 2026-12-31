import type { Incoming } from '../live/feed'
import { RemoteRefresh, stageSample, type RefreshHooks, type RefreshState, type Stream } from './refresh'

type Start = Extract<Incoming,{type:'start'}>
type Sample = Extract<Incoming,{type:'sample'}>
type Stage = {start:Start; samples:Sample[]}
type Change = {
  ticket:number
  targets:Set<string>
  before:Map<string,Stream>
  changing:Set<string>
  staged:Map<string,Stage>
  ended:Map<string,Stream>
  response?:Map<string,Stream>
  timer:ReturnType<typeof setTimeout>
  barrier:boolean
  switchMode:boolean
}
const same=(a:Stream,b:Stream)=>a.host===b.host && a.id===b.id && a.ticket===b.ticket
const valid=(n:unknown):n is number=>Number.isSafeInteger(n)&&Number(n)>0

/**
 * Keep the exclusive protocol for the default mode. Parallel operations
 * send a complete desired set, one transaction at a time. An unchanged
 * stream keeps its own ticket, history and process approvals. No state here
 * owns a file service, terminal, password or network address.
 */
export class WorkspaceRefresh {
  private readonly single:RemoteRefresh
  private readonly live=new Set<string>()
  private readonly paused=new Set<string>()
  private readonly retiring=new Set<string>()
  private readonly interrupted=new Set<string>()
  private readonly active=new Map<string,Stream>()
  private readonly generations=new Map<string,number>()
  private multi:boolean
  private inGroup:boolean
  private preferred=''
  private keeper=''
  private batchPause=false
  private revision=0
  private ticket=0
  private change?:Change
  private uncertain=false
  private closed=false

  constructor(private readonly hooks:RefreshHooks, multi=false){
    this.multi=multi
    this.inGroup=multi
    this.single=new RemoteRefresh({
      ...hooks,
      onIntent:(host,paused)=>this.markPaused(host,paused),
      onSafetyStop:()=>this.markAllPaused(),
      render:()=>this.sync(),
    })
  }
  private markPaused(host:string,value:boolean){
    if(value)this.paused.add(host)
    else this.paused.delete(host)
  }
  private markAllPaused(){
    for(const id of this.live)this.paused.add(id)
  }
  private eligible(id:string){return !this.paused.has(id)&&!this.interrupted.has(id)}
  private wanted(){
    if(this.batchPause)return new Set<string>()
    return new Set([...this.live].filter(id=>(this.multi||id===this.keeper)&&
      this.eligible(id)))
  }
  private difference(targets:Set<string>){
    const changed=new Set<string>()
    for(const id of targets)if(!this.active.has(id))changed.add(id)
    for(const id of this.active.keys())if(!targets.has(id))changed.add(id)
    return changed
  }
  get state():RefreshState{
    if(!this.inGroup)return {...this.single.state,membershipVersion:this.revision,switching:this.multi,
      changing:this.retiring.size?[...this.retiring]:undefined}
    const req=this.change
    const changing=this.difference(this.wanted())
    for(const id of this.retiring)changing.add(id)
    if(req)for(const host of req.changing)if(this.live.has(host))changing.add(host)
    return {
      primary:'',owner:'',multi:true,uncertain:this.uncertain,
      groupPaused:this.batchPause,membershipVersion:this.revision,
      running:[...this.active.keys()],changing:[...changing],
      switching:!this.multi||!!req?.switchMode,
      pending:req?{from:'',target:''}:undefined,
    }
  }
  private publish(){
    if(!this.closed){
      ++this.revision
      this.hooks.render(this.state)
    }
  }
  /** Also used for the settings preview, without changing any subscription. */
  singleKeeper(current:string){
    if(this.uncertain)return ''
    if(!this.inGroup)return this.single.state.owner
    const targets=this.wanted()
    const running=(id:string)=>targets.has(id)&&this.active.has(id)
    return running(current)?current:running(this.preferred)?this.preferred:
      [...this.active.keys()].find(running)??(targets.has(current)?current:[...targets][0]??'')
  }
  setMode(multi:boolean,current:string){
    if(this.closed||multi===this.multi)return
    if(!multi&&this.inGroup){
      const keep=this.singleKeeper(current)
      this.keeper=keep||(this.live.has(current)?current:this.live.has(this.preferred)?this.preferred:[...this.live][0]??'')
      if(this.batchPause){
        this.markAllPaused()
        this.batchPause=false
      }
    }
    this.multi=multi
    this.sync(true)
  }
  login(host:string,first:boolean,replaces:string[],live=true){
    if(this.closed||!host||host==='local')return
    for(const old of replaces){
      if(this.paused.delete(old))this.paused.add(host)
      if(this.preferred===old)this.preferred=host
      if(this.keeper===old)this.keeper=host
      this.interrupted.delete(old)
      this.generations.delete(old)
    }
    if(live){
      this.live.add(host)
      // A tray resume restores only the still-connected members that it
      // paused. New logins and reauthenticated sessions need their own click.
      if(this.batchPause)this.paused.add(host)
    }
    if(!this.inGroup){
      const version=this.revision
      this.single.login(host,first,replaces,live)
      if(this.revision===version)this.publish()
      return
    }
    if(live&&!this.keeper&&!this.multi&&first)this.keeper=host
    this.sync()
  }
  /** Offline history has a bounded lifetime in the host rail. */
  retain(ids:ReadonlySet<string>){
    for(const id of this.paused)if(!ids.has(id)&&!this.live.has(id))this.paused.delete(id)
  }
  disconnected(host:string){
    if(this.closed)return
    if(this.batchPause&&this.live.has(host))this.paused.add(host)
    this.live.delete(host)
    this.retiring.delete(host)
    this.active.delete(host)
    this.interrupted.delete(host)
    this.generations.delete(host)
    this.change?.staged.delete(host)
    if(!this.inGroup){this.single.disconnected(host);return}
    this.single.details(host,true)
    if(this.keeper===host)this.keeper=''
    if(this.batchPause&&![...this.live].some(id=>this.eligible(id)))this.batchPause=false
    if(this.change?.response)this.commit(this.change)
    else this.sync()
  }
  start(host:string){
    if(this.closed||!this.live.has(host))return
    if(!this.inGroup){if(!this.multi)this.single.start(host);return}
    if(!this.multi||this.uncertain)return
    if(this.batchPause){
      // Resuming just one host must not resume the rest of a tray pause.
      this.markAllPaused()
      this.batchPause=false
    }
    this.paused.delete(host)
    this.interrupted.delete(host)
    this.sync()
  }
  promote(host:string){
    if(!this.closed&&this.live.has(host)&&!this.inGroup&&!this.multi)this.single.promote(host)
  }
  pause(host:string){
    if(this.closed||!this.live.has(host))return
    if(!this.inGroup){if(!this.multi)this.single.pause(host);return}
    if(!this.multi||this.uncertain||this.batchPause)return
    this.paused.add(host)
    this.sync()
  }
  pauseAll(){
    if(!this.multi||!this.inGroup||this.closed||this.change||this.uncertain||!this.active.size)return
    this.batchPause=true
    this.sync()
  }
  resumeAll(){
    if(!this.multi||!this.inGroup||this.closed||this.change||this.uncertain||this.active.size)return
    if(!this.batchPause){
      for(const host of this.live)this.paused.delete(host)
      this.interrupted.clear()
    }
    this.batchPause=false
    this.sync()
  }
  reconcile(){
    const state=this.state
    if(this.closed||!state.uncertain||state.pending)return
    // A disconnect, including a helper crash, may precede confirmation.
    // Remember the user's stop for these identities while they are still live.
    this.markAllPaused()
    if(!this.inGroup)this.single.reconcile()
    else this.issue(new Set(),false,true)
  }
  sanitize(host:string,event:Incoming){return this.single.sanitize(host,event)}
  details(host:string,enabled:boolean){
    this.single.details(host,enabled)
    const staged=this.change?.staged.get(host)
    if(!enabled&&staged)staged.samples=staged.samples.map(s=>this.sanitize(host,s) as Sample)
  }

  private sync(switchMode=false){
    if(this.closed)return
    if(!this.inGroup){
      const state=this.single.state
      if(!this.multi||state.pending||state.uncertain){this.publish();return}
      this.preferred=state.primary
      this.ticket=this.single.sequence
      const stream=this.single.active
      if(stream&&this.live.has(stream.host)){
        this.active.set(stream.host,stream)
        this.generations.set(stream.host,stream.id)
      }
      this.inGroup=true
      switchMode=true
    }
    if(this.change||this.uncertain){this.publish();return}
    const wanted=this.wanted()
    if(this.difference(wanted).size){this.issue(wanted,switchMode||!this.multi);return}
    if(!this.multi){
      const retained=this.active.get(this.keeper)
      this.single.adopt(this.keeper,retained,this.ticket)
      this.inGroup=false
      this.active.clear()
      this.generations.clear()
      this.interrupted.clear()
      this.keeper=''
    }
    this.publish()
  }
  private issue(targets:Set<string>,switchMode:boolean,barrier=false){
    const ticket=++this.ticket
    const request:Change={
      ticket,targets,switchMode,barrier,before:new Map(this.active),changing:this.difference(targets),
      staged:new Map(),ended:new Map(),
      timer:setTimeout(()=>this.fail(request,true),20000),
    }
    this.change=request
    this.publish()
    const command=barrier?this.hooks.call('monitor.pause',{host:'',ticket}):
      this.hooks.call('monitor.set',{ticket,hosts:[...targets]})
    void command.then(reply=>this.ack(request,reply),error=>this.fail(request,false,error?.unavailableHosts))
  }
  private clear(req:Change){
    clearTimeout(req.timer)
    if(this.change===req)this.change=undefined
  }
  private ack(req:Change,value:unknown){
    if(this.change!==req||this.closed)return
    const reply=value as (Stream&{streams?:Stream[]})|null
    if(reply?.ticket!==req.ticket){this.fail(req,true);return}
    if(req.barrier){
      if(reply.host!==''||reply.id!==0){this.fail(req,true);return}
      this.clear(req)
      this.uncertain=false
      this.batchPause=false
      this.markAllPaused()
      for(const id of this.active.keys())this.hooks.freeze(id)
      this.active.clear()
      this.sync()
      return
    }
    if(!Array.isArray(reply.streams)||reply.streams.length>req.targets.size){this.fail(req,true);return}
    const response=new Map<string,Stream>()
    for(const stream of reply.streams){
      if(!stream||!req.targets.has(stream.host)||response.has(stream.host)||!valid(stream.id)||!valid(stream.ticket)){
        this.fail(req,true);return
      }
      const existing=req.before.get(stream.host)
      if((!existing||!same(stream,existing))&&(stream.ticket!==req.ticket||
         stream.id<=(this.generations.get(stream.host)??0))){
        this.fail(req,true);return
      }
      response.set(stream.host,stream)
    }
    for(const id of req.targets)if(this.live.has(id)&&!response.has(id)&&!req.ended.has(id)){
      this.fail(req,true);return
    }
    req.response=response
    this.commit(req)
  }
  private commit(req:Change){
    if(!req.response||req!==this.change)return
    const next=new Map<string,Stream>()
    for(const [host,stream] of req.response){
      if(!this.live.has(host))continue
      const ended=req.ended.get(host)
      if(ended&&same(stream,ended))continue
      const old=this.active.get(host)
      if(!old||!same(old,stream)){
        const staged=req.staged.get(host)
        if(!staged)return // ACK and start can arrive in either order.
        if(staged.start.id!==stream.id||stream.ticket!==req.ticket){this.fail(req,true);return}
      }
      next.set(host,stream)
    }
    this.clear(req)
    for(const [host,old] of this.active){
      if(!next.has(host)||!same(next.get(host)!,old))this.hooks.freeze(host)
    }
    this.active.clear()
    for(const [host,stream] of next){
      this.active.set(host,stream)
      this.generations.set(host,stream.id)
      const staged=req.staged.get(host)
      if(staged&&staged.start.id===stream.id){
        this.interrupted.delete(host)
        this.hooks.start(host,staged.start,staged.samples)
      }
    }
    this.sync()
  }
  private fail(req:Change,ambiguous:boolean,missing?:unknown){
    if(this.closed||req!==this.change)return
    this.clear(req)
    if(req.barrier){
      this.uncertain=true
      this.hooks.warn('尚未确认远程采样已停止，请在监控页重试。')
      this.publish()
      return
    }
    if(ambiguous||req.staged.size){
      this.uncertain=true
      this.hooks.warn('未能核对刷新状态，正在停止远程采样。连接和会话会保留。')
      this.issue(new Set(),false,true)
      return
    }
    // The SSH helper can detect a closed connection before its disconnect
    // notification reaches the renderer. Only a valid subset of this exact
    // request may be removed. Never infer a loss from a generic error string.
    if(Array.isArray(missing)&&missing.length&&missing.length<=req.targets.size&&
       new Set(missing).size===missing.length&&missing.every(id=>req.targets.has(id))){
      for(const id of missing)if(this.live.has(id)){
        this.live.delete(id)
        this.retiring.add(id)
        if(this.keeper===id)this.keeper=''
        // The helper has retired this transport for sampling. Its file
        // transfer can still be draining, so leave the connection alone.
        // Keeping it in active would cause an unbounded stop/retry loop if
        // the next set is refused while waiting for the disconnect event.
        if(this.active.delete(id))this.hooks.freeze(id)
      }
      this.sync()
      return
    }
    // A known rejection cannot add workers. Recompute once if a requested
    // login vanished while the command was in the native queue.
    if([...req.targets].some(id=>!this.live.has(id))){
      this.sync()
      return
    }
    if(!this.multi&&this.active.size){
      this.uncertain=true
      this.hooks.warn('未能切回单台刷新，正在停止远程采样。')
      this.issue(new Set(),false,true)
      return
    }
    let failed=false
    for(const id of req.changing){
      if(!this.live.has(id))continue
      if(req.targets.has(id)&&!this.active.has(id)&&!this.paused.has(id)){
        this.interrupted.add(id)
        this.hooks.failure(id,'未能开启刷新，请在对应主机上重试。',true)
        failed=true
      }else if(!req.targets.has(id)&&this.active.has(id)){
        this.paused.delete(id)
        this.batchPause=false
      }
    }
    if(!failed)this.hooks.warn('刷新设置未生效，请核对状态并重试。')
    this.sync()
  }
  receive(host:string,event:Incoming,ticket:number){
    if(this.closed||!this.live.has(host)||!valid(event.id))return false
    if(!this.inGroup)return this.single.receive(host,event,ticket)
    if(!valid(ticket))return false
    const current=this.active.get(host)
    const req=this.change
    if(current&&current.ticket===ticket&&current.id===event.id){
      if(event.type==='sample')return !this.uncertain&&(!req||req.targets.has(host))
      if(event.type!=='end')return false
      this.active.delete(host)
      req?.ended.set(host,current)
      if(!req||req.targets.has(host))this.interrupted.add(host)
      if(req?.response)this.commit(req)
      else this.sync()
      return true
    }
    if(!req||req.barrier||req.ticket!==ticket||!req.targets.has(host))return false
    if(event.type==='start'){
      if(event.kind!=='ssh'||!Number.isSafeInteger(event.at)||event.id<=(this.generations.get(host)??0)||
         req.staged.has(host))return false
      req.staged.set(host,{start:event,samples:[]})
      if(req.response)this.commit(req)
    }else{
      const stage=req.staged.get(host)
      if(!stage||stage.start.id!==event.id)return false
      if(event.type==='end'){
        req.ended.set(host,{host,ticket,id:event.id})
        this.interrupted.add(host)
        this.hooks.failure(host,'采样在启动期间中断，请重试。',true)
        if(req.response)this.commit(req)
      }else stageSample(stage.samples,event)
    }
    return false
  }
  bridgeFailed(){
    if(this.closed)return
    if(this.change)this.clear(this.change)
    if(this.inGroup&&!this.multi){
      // A failed return to exclusive mode must not resurrect the primary
      // from before the switch. Only a fresh login can resume the keeper.
      const stream=!this.uncertain&&this.eligible(this.keeper)?this.active.get(this.keeper):undefined
      this.single.adopt(this.keeper,stream,this.ticket)
    }
    if(this.batchPause)this.markAllPaused()
    this.batchPause=false
    this.active.clear()
    this.generations.clear()
    this.live.clear()
    this.retiring.clear()
    this.interrupted.clear()
    this.inGroup=this.multi
    this.uncertain=false
    this.keeper=''
    this.single.bridgeFailed()
  }
  dispose(){
    this.closed=true
    if(this.change)this.clear(this.change)
    this.single.dispose()
    this.active.clear()
    this.live.clear()
    this.retiring.clear()
  }
}
