import type { FilesAPI, PTYAPI, PTYEvent, TransferProgress, WindowState } from './types'
import type { Incoming } from '../live/feed'
import type { UpdateState } from './updates'

type Native = {
  addEventListener(name:'message', listener:(e: MessageEvent) => void):void
  removeEventListener(name:'message', listener:(e: MessageEvent) => void):void
  postMessage(msg: Record<string,unknown>):void
}

export type IdentityCheck = {type:'fingerprint';token:string;name:string;endpoint:string;keyType:string;fingerprint:string}
export type ServerMessage =
  | (Incoming & {epoch?:number})
  | {type:'capabilities';hardware?:boolean;book?:boolean;version?:string;tray?:boolean;background?:boolean;visibility?:number;catalogCheck?:boolean;updates?:boolean}
  | {type:'update';state:UpdateState}
  | {type:'window.visibility';background:boolean;visibility?:number}
  | {type:'tray';action:'settings'|'pause'|'resume';revision:number}
  | {type:'trayAvailability';available:boolean}
  | {type:'fatal';error:string}
  | {type:'disconnected';host:string;intentional:boolean}
  | {type:'monitor';host:string;ticket:number;event:Incoming}

type Pending = {op:string;resolve:(result:any)=>void;reject:(error:Error)=>void;timer?:number;openToken?:string}
const independent=(op:string)=>op==='local'||op==='device.local'||op==='app.info'||op==='tray.state'||op==='tray.hide'||op.startsWith('update.')
// Include requests before React receives a terminal count, draft flag or transfer row.
const blocksRestart=new Set(['connect','connect.cancel','disconnect','pickKey','pickLocal','book.save','book.remove',
  'profiles.rename','save','mkdir','remove','move','transfer','cancel','pty.open','pty.close','process.terminate'])
type AnyEvent = ServerMessage | IdentityCheck | PTYEvent | TransferProgress | { type:'reply'; req:number;value?:unknown;error?:string;unavailableHosts?:unknown }

export class DesktopChannel {
  private readonly channel=(window as Window & {chrome?:{webview?:Native}}).chrome?.webview
  private seq=0
  private pending=new Map<number,Pending>()
  private workCount=0
  private readonly workListeners=new Set<()=>void>()
  hasPendingWork=()=>this.workCount>0
  watchWork=(fn:()=>void)=>{
    this.workListeners.add(fn)
    return ()=>{this.workListeners.delete(fn)}
  }
  private abandonedOpens=new Map<number,string>()
  private adopted=new Set<string>()
  private cleanup=new Map<string,string>()
  private cleanupTimer?:number
  private readonly identities=new Set<(check:IdentityCheck)=>void>()
  onIdentity=(fn:(check:IdentityCheck)=>void)=>{
    this.identities.add(fn)
    return ()=>{this.identities.delete(fn)}
  }
  private output=new Set<(event:PTYEvent)=>void>()
  private jobs=new Set<(event:TransferProgress)=>void>()
  private receive: ((event:ServerMessage)=>void)|null = null
  private broken=false
  private transportEpoch=0
  private windowState:WindowState={hidden:false,generation:0}
  private visibility=new Set<(state:WindowState)=>void>()
  get windowGeneration(){return this.windowState.generation}
  get windowHidden(){return this.windowState.hidden}
  onWindowState=(fn:(state:WindowState)=>void)=>{
    this.visibility.add(fn)
    return ()=>{this.visibility.delete(fn)}
  }
  get unavailable(){return !this.channel||this.broken}
  adoptLogin(id:string){this.adopted.add(id)}
  releaseUnusedLogin(id:unknown,token:string){
    if(!token||typeof id!=='string'||!id||id==='local'||this.adopted.has(id))return
    this.cleanup.set(token,id)
    if(this.cleanupTimer!==undefined)return
    const epoch=this.transportEpoch
    // Finish the whole delivery turn before reclaiming an ID. A newer
    // login can still be awaiting its promise continuation in this batch.
    this.cleanupTimer=window.setTimeout(()=>{
      this.cleanupTimer=undefined
      if(epoch!==this.transportEpoch)return
      for(const [token,host] of this.cleanup)if(!this.adopted.has(host)){
        void this.call('disconnect',{host,token}).catch(()=>{})
      }
      this.cleanup.clear()
    },0)
  }
  private retireLogin(req:number,pending:Pending,message:string){
    if(this.pending.get(req)!==pending)return
    this.pending.delete(req)
    clearTimeout(pending.timer)
    const token=pending.openToken
    pending.reject(new Error(message))
    if(!token)return
    this.abandonedOpens.set(req,token)
    void this.call<boolean>('connect.cancel',{token}).then(ack=>{
      // The native bridge cancels before publication or takes ownership
      // of an already-created transport. Keep the fallback until confirmed.
      if(ack===true)this.abandonedOpens.delete(req)
    }).catch(()=>{})
  }
  cancelLogin(token:string){
    for(const [req,pending] of this.pending){
      if(pending.op==='connect'&&pending.openToken===token){
        this.retireLogin(req,pending,'连接已取消。')
        return
      }
    }
  }
  private failAll(message:string,childOnly=false){
    for(const [id,item] of this.pending){
      if(childOnly&&independent(item.op))continue
      clearTimeout(item.timer)
      item.reject(new Error(message))
      this.pending.delete(id)
    }
    this.abandonedOpens.clear()
    this.adopted.clear()
    clearTimeout(this.cleanupTimer)
    this.cleanupTimer=undefined
    this.cleanup.clear()
  }
  private onMessage=(event:MessageEvent<AnyEvent>)=>{
    const data=event.data
    if(!data || typeof data!=='object')return
    // The Windows sampler is independent of the child process. Once the
    // child has failed, its buffered messages must not revive a lost peer.
    if(this.broken&&!['start','sample','end','reply','capabilities','tray','trayAvailability','window.visibility','update'].includes(data.type))return
    // Invalidate process approvals synchronously, even if React batches a
    // hide and a restore in one turn before a queued click is delivered.
    if(data.type==='capabilities'||data.type==='window.visibility'){
      this.windowState={hidden:!!data.background,generation:data.visibility??(this.windowGeneration+Number(!!data.background))}
      for(const receive of this.visibility)receive(this.windowState)
    }
    if(data.type==='fingerprint'){
      // Record the challenge synchronously. The next message can settle a
      // connect request before React has painted the confirmation dialog.
      for(const accept of this.identities)accept(data)
    }else if(data.type==='reply'){
      const entry=this.pending.get(data.req)
      if(!entry){
        const token=this.abandonedOpens.get(data.req)
        if(token){
          this.abandonedOpens.delete(data.req)
          if(!data.error)this.releaseUnusedLogin((data.value as {id?:unknown}|undefined)?.id,token)
        }
        return
      }
      this.pending.delete(data.req)
      clearTimeout(entry.timer)
      if(data.error){
        const reason=new Error(data.error)
        if(entry.op==='monitor.set'&&Array.isArray(data.unavailableHosts))
          Object.assign(reason,{unavailableHosts:data.unavailableHosts})
        entry.reject(reason)
      }else {
        if(entry.op==='bridge.restart'&&data.value===true)this.broken=false
        entry.resolve(data.value)
      }
    }else if(data.type==='closed'||data.type==='output'){
      for(const cb of this.output)cb(data)
    }else if(data.type==='progress'){
      for(const cb of this.jobs)cb(data)
    }else{
      if(data.type==='fatal'){
        this.transportEpoch++
        this.broken=true
        this.failAll(data.error,true)
      }
      if(data.type==='disconnected')this.adopted.delete(data.host)
      this.receive?.(data)
    }
  }
  attach(fn:(event:ServerMessage)=>void, local=true){
    this.receive=fn
    if(!this.channel){
      fn({type:'fatal',error:'请打开 Windows 工作台，网页没有采集器或 SSH 连接组件。'})
      return
    }
    this.channel.addEventListener('message',this.onMessage)
    this.channel.postMessage({op:'ready',local})
    return ()=>{
      this.channel?.removeEventListener('message',this.onMessage)
      this.failAll('工作台已关闭')
      this.receive=null
    }
  }
  call=<T = void>(op:string, data:Record<string,unknown>={}): Promise<T> => {
    const req=++this.seq
    const response=new Promise<T>((resolve,reject)=>{
      if(!this.channel || (this.broken&&!independent(op)&&op!=='bridge.restart')){reject(new Error('连接组件不可用，请先恢复连接组件。'));return}
      if(op==='connect'&&this.abandonedOpens.size>=128){
        reject(new Error('连接组件持续未回应取消请求，请稍后重试。已有连接不会被断开。'))
        return
      }
      const pending:Pending={op,resolve,reject}
      if(!['pickLocal','pickKey','transfer'].includes(op)){
        const opening=op==='connect'
        if(opening&&typeof data.token==='string')pending.openToken=data.token
        const wait=opening?90000:op==='device.local'?6000:45000
        pending.timer=window.setTimeout(()=>{
          // A manual cancel and a deadline retire the same pending entry.
          // Keep its request IDs, never the form or its authentication data.
          if(opening){this.retireLogin(req,pending,'等待连接超时，请检查网络后重试。');return}
          this.pending.delete(req)
          reject(new Error('等待操作结果超时，状态未确认，请检查后再试。'))
        },wait)
      }
      this.pending.set(req,pending)
      try{this.channel.postMessage({...data,op,req})}
      catch{clearTimeout(pending.timer);this.pending.delete(req);reject(new Error('请求发送失败'))}
    })
    if(blocksRestart.has(op)){
      if(++this.workCount===1)for(const fn of this.workListeners)fn()
      const finish=()=>{if(--this.workCount===0)for(const fn of this.workListeners)fn()}
      void response.then(finish,finish)
    }
    return response
  }
  directoryChanged:(path:string)=>void=()=>{}
  files: FilesAPI = {
    onWindowState:this.onWindowState,
    pickLocal:async()=>{
      const epoch=this.transportEpoch
      const path=await this.call<string|null>('pickLocal')
      // A picker response can share a delivery turn with child exit. Do
      // not restore a path that the replacement helper never authorized.
      if(this.broken||epoch!==this.transportEpoch)return null
      if(path)this.directoryChanged(path)
      return path||null
    },
    list:(host,side,path)=>this.call('list',{host,side,path}),
    read:(host,side,path,revision)=>this.call('read',{host,side,path,revision}),
    version:(host,side,path,revision)=>this.call('version',{host,side,path,revision}),
    save:(host,side,path,revision,data)=>this.call('save',{host,side,path,revision,data}),
    createDirectory:(host,side,path)=>this.call('mkdir',{host,side,path}),
    move:(host,side,path,to,revision)=>this.call('move',{host,side,path,to,revision}),
    remove:(host,side,path,revision)=>this.call('remove',{host,side,path,revision}),
    transfer:(host,{localId,...fields})=>this.call('transfer',{host,...fields,localid:localId}),
    cancel:(host,job)=>this.call('cancel',{host,job}),
    progress:fn=>{this.jobs.add(fn);return ()=>{this.jobs.delete(fn)}},
  }
  pty:PTYAPI={
    getWindowState:()=>this.windowState,
    onWindowState:this.onWindowState,
    open:(host,session,cols,rows,shell)=>{
      if(host==='local' ? shell!=='powershell'&&shell!=='cmd' : !host||shell!==undefined)
        return Promise.reject(new Error('终端类型与目标主机不符，未建立会话。'))
      return this.call('pty.open',{host,session,cols,rows,...(shell?{shell,visibility:this.windowGeneration}:{})})
    },
    write:(host,session,data)=>this.call('pty.write',{host,session,data}),
    close:(host,session)=>this.call('pty.close',{host,session}),
    resize:(host,session,cols,rows)=>this.call('pty.resize',{host,session,cols,rows}),
    events:fn=>{this.output.add(fn);return ()=>{this.output.delete(fn)}},
  }
}
