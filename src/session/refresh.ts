import type { Incoming } from '../live/feed'

type Start = Extract<Incoming, { type:'start' }>
type Sample = Extract<Incoming, { type:'sample' }>
export type Stream = {host:string; ticket:number; id:number}
type Attempt = {host:string; start?:Start; samples:Sample[]}

// WebView messages can deliver readings before a control reply. Keep the
// normal 5 s observations for the 20 s handshake, plus one boundary sample.
// A missing first frame would lose CPU, disk and network counter baselines.
export function stageSample(samples:Sample[],event:Sample){
  if(!Number.isSafeInteger(event.seq)||event.seq<=(samples.at(-1)?.seq??0))return
  if(samples.length>=6)samples.shift()
  samples.push(event)
}
type Request = {
  ticket: number
  target: string  // Empty only for pause or recovery.
  from: string
  barrier: boolean
  superseded: boolean
  ack?: Stream
  timer: ReturnType<typeof setTimeout>
}
export type RefreshState = {
  primary: string
  owner: string
  pending?: Pick<Request, 'target'|'from'>
  uncertain: boolean
  multi?: boolean
  running?: readonly string[]
  changing?: readonly string[]
  switching?: boolean
  groupPaused?:boolean
  membershipVersion?:number
}
export function isRefreshing(state:RefreshState, id:string){
  return !!id&&!state.uncertain&&(state.multi?!!state.running?.includes(id):state.owner===id)
}
export function refreshBusy(state:RefreshState, id:string){
  return !!(state.uncertain||state.switching||state.changing?.includes(id)||
    !state.multi&&(state.pending?.from===id||state.pending?.target===id))
}
export type RefreshHooks = {
  call: (op:string, data:Record<string,unknown>)=>Promise<unknown>
  render: (state:RefreshState)=>void
  freeze: (id:string)=>void
  start: (host:string,event:Start,samples:readonly Sample[])=>void
  failure: (id:string, message:string, primary:boolean)=>void
  warn: (message:string)=>void
  onIntent?: (host:string,paused:boolean)=>void
  onSafetyStop?: ()=>void
}

/**
 * Remote monitoring has one primary slot, even while paused. Browsing a
 * host never enters this state machine. Tickets order intent across hosts;
 * stream ids distinguish different runs on the same authenticated peer.
 */
export class RemoteRefresh {
  private primary=''
  private stream?:Stream
  private resumeOnReconnect=false
  private pending?:Request
  private ticket=0
  private uncertain=false
  private generations=new Map<string,number>()
  private suppressed=new Set<string>()
  // In A -> B -> A, the bridge may reuse A's already-started worker. Keep
  // only outstanding requests, and their bounded early samples. Nothing
  // from a superseded request is displayed without a matching acknowledgement.
  private attempts=new Map<number,Attempt>()
  private closed=false

  constructor(private hooks:RefreshHooks){}

  // A mode change never abandons an in-flight exclusive handoff. Identical
  // authenticated streams may continue without an artificial end/start.
  get active(){return this.stream}
  get sequence(){return this.ticket}
  adopt(primary:string,stream:Stream|undefined,ticket:number){
    if(this.closed||this.pending||ticket<this.ticket||stream&&stream.host!==primary)
      throw new Error('当前刷新状态尚未就绪')
    this.ticket=ticket
    this.primary=primary
    this.stream=stream
    this.resumeOnReconnect=!!stream
    this.uncertain=false
    this.attempts.clear()
    this.generations.clear()
    if(stream){
      this.generations.set(stream.host,stream.id)
    }
  }

  get state():RefreshState {
    const p=this.pending
    return {primary:this.primary,owner:this.stream?.host??'',uncertain:this.uncertain,
      pending:p?{target:p.target,from:p.from}:undefined}
  }
  private publish(){
    if(!this.closed)this.hooks.render(this.state)
  }
  login(host:string,first:boolean,replaces:string[],live=true){
    const reconnecting=!!this.primary&&replaces.includes(this.primary)
    if(!reconnecting && (this.primary || !first || !live))return
    if(!reconnecting)this.resumeOnReconnect=true
    this.primary=host
    this.publish()
    if(live&&!this.pending&&!this.uncertain&&this.resumeOnReconnect)this.start(host)
  }
  /** These two entry points are deliberately different. An ordinary resume
   * or retry can never start a secondary host, even from a stale dialog. */
  start(host:string){
    if(host&&host===this.primary)this.issue(host)
  }
  promote(host:string){
    if(host&&host!==this.primary)this.issue(host)
  }
  pause(host:string){
    if(this.closed||this.primary!==host||this.stream?.host!==host||this.pending||this.uncertain)return
    // Another host may be promoted before the pause reply. Remember this
    // explicit stop even if the later handoff supersedes that reply.
    this.resumeOnReconnect=false
    this.hooks.onIntent?.(host,true)
    this.issue('')
  }
  reconcile(){
    if(this.closed||!this.uncertain||this.pending)return
    this.resumeOnReconnect=false
    this.issue('',true)
  }

  private issue(target:string,barrier=false){
    if(this.closed||this.pending?.target===target)return
    if(!this.pending&&this.stream?.host===target&&!this.uncertain)return
    const previous=this.pending
    if(previous)this.clear(previous)
    const ticket=++this.ticket
    const request:Request={
      ticket,target,from:this.stream?.host??this.primary,barrier,superseded:!!previous||this.uncertain,
      timer:setTimeout(()=>this.timeout(request),20000),
    }
    this.pending=request
    if(target){
      this.attempts.set(ticket,{host:target,samples:[]})
      if(this.attempts.size>24)this.attempts.delete(this.attempts.keys().next().value!)
    }
    this.publish()
    const host=target||(barrier?'':request.from)
    void this.hooks.call(target?'monitor':'monitor.pause',{host,ticket})
      .then(value=>this.acknowledge(request,value as Stream|undefined),error=>this.fail(request,error))
      .catch(error=>this.fail(request,error,true))
  }
  private acknowledge(request:Request,reply?:Stream){
    if(this.pending!==request)return
    const {target,ticket}=request
    if(!target){
      if(reply?.ticket!==ticket||reply.host!==''||reply.id!==0)
        throw new Error('尚未确认远程采样已停止，请重试。')
      this.finishPause(request)
      return
    }
    if(!reply)throw new Error('未能确认刷新主机，请重试。')
    if(reply.host!==target||!Number.isSafeInteger(reply.id)||reply.id<1||
        !Number.isSafeInteger(reply.ticket)||reply.ticket<1||reply.ticket>ticket)
      throw new Error('未能确认刷新主机，请重试。')
    if(this.stream?.host===target&&this.stream.id===reply.id&&this.stream.ticket===reply.ticket){
      this.clear(request)
      this.attempts.clear()
      this.uncertain=false
      this.publish()
      return
    }
    const candidate=this.attempts.get(reply.ticket)
    if(!candidate || candidate.host!==target || reply.id<=(this.generations.get(target)??0))
      throw new Error('该次采样已结束，请重新开启。')
    request.ack=reply
    if(candidate.start?.id===reply.id)this.begin(request,reply.ticket,candidate.start,candidate.samples)
  }
  private clear(request:Request){
    clearTimeout(request.timer)
    if(this.pending===request)this.pending=undefined
  }
  private finishPause(request:Request){
    this.clear(request)
    if(this.stream)this.hooks.freeze(this.stream.host)
    this.stream=undefined
    this.attempts.clear()
    this.resumeOnReconnect=false
    if(request.barrier)this.hooks.onSafetyStop?.()
    this.uncertain=false
    this.publish()
  }
  private begin(request:Request,ticket:number,start:Start,samples:readonly Sample[]=[]){
    this.clear(request)
    if(this.stream&&this.stream.host!==request.target)this.hooks.freeze(this.stream.host)
    this.primary=request.target
    this.stream={host:request.target,ticket,id:start.id}
    this.resumeOnReconnect=true
    this.hooks.onIntent?.(request.target,false)
    this.uncertain=false
    this.attempts.clear()
    this.generations.set(request.target,start.id)
    this.hooks.start(request.target,start,samples)
    this.publish()
  }
  private fail(request:Request,error:unknown,unconfirmed=false){
    if(this.pending!==request)return
    this.clear(request)
    this.attempts.delete(request.ticket)
    if(!request.target&&!request.barrier&&!unconfirmed&&this.stream?.host===request.from){
      this.resumeOnReconnect=true
      this.hooks.onIntent?.(request.from,false)
    }
    if(request.barrier||unconfirmed)this.uncertain=true
    const reason=error instanceof Error?error.message:'切换刷新主机失败，请重试。'
    if(request.target)this.hooks.failure(request.target,reason,request.target===this.primary)
    else this.hooks.warn(reason)
    // A command superseded before start can have a live native worker even
    // if the next command failed. Fence it once, never spin on errors.
    if(!request.barrier&&(unconfirmed||request.superseded&&request.target))this.issue('',true)
    else this.publish()
  }
  private timeout(request:Request){
    if(this.pending!==request)return
    this.fail(request,new Error('等待采样响应超时，请重试。'),true)
  }

  /** Only validated sample/end events are forwarded to the feed reducer.
   * start is applied here so an early start can be paired with its ACK. */
  receive(host:string,event:Incoming,ticket:number){
    if(this.closed||!host||!Number.isSafeInteger(event.id)||event.id<1)return false
    if(!Number.isSafeInteger(ticket)||ticket<1)return false
    const pending=this.pending
    if(event.type==='start'){
      // A safety stop or replacement may still be refused. In the meantime
      // stage a known earlier start so a later ACK can reuse the live worker.
      // The host comparison below prevents activation during a stop.
      if(!pending || event.kind!=='ssh' || !Number.isSafeInteger(event.at) ||
          event.id<=(this.generations.get(host)??0))return false
      const attempt=this.attempts.get(ticket)
      if(!attempt||attempt.host!==host||attempt.start)return false
      attempt.start=event
      // A matching start is emitted only after the bridge accepts this exact handoff.
      // Consume it immediately so queued samples are not lost while the reply is in flight.
      const match=pending.ack ? pending.ack.ticket===ticket&&pending.ack.id===event.id : pending.ticket===ticket
      if(host===pending.target&&match)this.begin(pending,ticket,event)
      return false
    }
    const run=this.stream
    if(!run||run.host!==host||run.id!==event.id||run.ticket!==ticket){
      const candidate=this.attempts.get(ticket)
      if(candidate?.host===host&&candidate.start?.id===event.id){
        if(event.type==='end'){
          this.attempts.delete(ticket)
          this.generations.set(host,Math.max(event.id,this.generations.get(host)??0))
        }else stageSample(candidate.samples,event)
      }
      return false
    }
    if(event.type==='end'){
      this.stream=undefined
      if(event.status==='paused'&&pending?.target===''&&!pending.barrier)this.finishPause(pending)
      else this.publish()
      return true
    }
    return !pending&&!this.uncertain
  }
  sanitize(host:string,event:Incoming):Incoming{
    if(event.type!=='sample'||!this.suppressed.has(host))return event
    return {...event,reading:{...event.reading,processes:undefined,mounts:undefined,mountStatus:undefined}}
  }
  details(host:string,enabled:boolean){
    if(enabled){this.suppressed.delete(host);return}
    this.suppressed.add(host)
    for(const attempt of this.attempts.values())if(attempt.host===host){
      attempt.samples=attempt.samples.map(s=>this.sanitize(host,s) as Sample)
    }
  }
  disconnected(host:string){
    this.suppressed.delete(host)
    const pending=this.pending
    if(pending?.target===host)this.clear(pending)
    if(this.stream?.host===host)this.stream=undefined
    for(const [ticket,attempt] of this.attempts)if(attempt.host===host)this.attempts.delete(ticket)
    this.generations.delete(host)
    if(pending?.target===host&&pending.superseded)this.issue('',true)
    else this.publish()
  }
  bridgeFailed(){
    if(this.pending)this.clear(this.pending)
    this.stream=undefined
    this.uncertain=false
    this.attempts.clear()
    this.generations.clear()
    this.suppressed.clear()
    this.publish()
  }
  dispose(){
    this.closed=true
    if(this.pending)this.clear(this.pending)
    this.attempts.clear()
  }
}
