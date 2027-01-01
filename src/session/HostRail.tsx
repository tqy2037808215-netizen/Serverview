import { useCallback, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type Ref } from 'react'
import { createPortal } from 'react-dom'
import {
  Activity, ArrowUpToLine, Check, FolderOpen, Info, Monitor, Pause, PcCase, Pencil,
  Play, Plug, Server, Settings2, SquarePen, SquareTerminal, Unplug, type LucideIcon,
} from 'lucide-react'
import { DisclosureTriangle } from '../ui'
import type { Feed } from '../live/feed'
import { savedLink, type Linked } from './Connect'
import type { HostProfile } from './HostBook'
import type { RenameTarget } from './renameTypes'
import { hostLabel, catalogLabel } from './display'
import { isRefreshing, refreshBusy, type RefreshState } from './refresh'
import type { LocalSampling } from './useFeedHistory'
import { aliasNumber, savedNumber, type HostNumbers } from './hostNumbers'
import './hostRail.css'

export type HostAction = 'overview'|'device'|'files'|'shell'|'status'|'pause'|'resume'|'retry'|'retryPause'|'disconnect'
export type HostMenuTrigger = (node:HTMLButtonElement,x:number,y:number)=>void

type Props = {
  sources: Linked[]
  feeds: Record<string,Feed>
  current: string
  refresh: RefreshState
  numbers: HostNumbers
  duplicates: ReadonlySet<string>
  aliases: string[]
  saved: HostProfile[]
  labels: ReadonlyMap<string,string>
  records: HostProfile[]
  rename: (target:RenameTarget)=>void
  choose: (id:string)=>void
  action: (id:string,action:HostAction)=>void
  localState: LocalSampling
  currentMenu: Ref<HostMenuTrigger>
  promote: (id:string)=>void
  manage: ()=>void
  login: (peer?:Linked,alias?:string)=>void
  edit: (profile?:HostProfile,source?:Linked,alias?:string)=>void
  canEdit:boolean
  refs:ReadonlyMap<string,string>
}

type Item = {label:string; icon:LucideIcon; run:()=>void; disabled?:boolean; group?:'monitor'|'manage'|'danger'}
type HostButtonProps = ComponentPropsWithoutRef<'button'> & {
  name:string; rename?:()=>void; items:Item[]; manage:()=>void
  external?: Ref<HostMenuTrigger>
}
type Anchor = {node:HTMLButtonElement; x:number; y:number}

function HostMenu({anchor,name,items,rename,close,manage}:Pick<HostButtonProps,'name'|'items'|'rename'|'manage'> & {
  anchor:Anchor; close:(restore?:boolean)=>void
}){
  const menu=useRef<HTMLDivElement>(null)
  useLayoutEffect(()=>{
    const node=menu.current!
    function place(){
      if(!anchor.node.getClientRects().length){
        close()
        document.querySelector<HTMLButtonElement>('.desk .sv-current-host')?.focus({preventScroll:true})
        return
      }
      node.style.left=Math.max(6,Math.min(anchor.x,innerWidth-node.offsetWidth-6))+'px'
      node.style.top=Math.max(6,Math.min(anchor.y,innerHeight-node.offsetHeight-6))+'px'
    }
    const outside=(event:Event)=>{if(!node.contains(event.target as Node))close()}
    const blur=()=>close(true)
    place()
    node.querySelector<HTMLButtonElement>('button:enabled')?.focus({preventScroll:true})
    const observer=new ResizeObserver(place)
    observer.observe(node)
    observer.observe(anchor.node)
    document.addEventListener('focusin',outside,true)
    document.addEventListener('pointerdown',outside,true)
    document.addEventListener('wheel',outside,{capture:true,passive:true})
    window.addEventListener('resize',place)
    window.addEventListener('blur',blur)
    return ()=>{
      observer.disconnect()
      document.removeEventListener('focusin',outside,true)
      document.removeEventListener('pointerdown',outside,true)
      document.removeEventListener('wheel',outside,true)
      window.removeEventListener('resize',place)
      window.removeEventListener('blur',blur)
    }
  },[anchor,close])
  useLayoutEffect(()=>{
    // A live refresh handoff can disable the currently focused menu item.
    if(document.activeElement===document.body||document.activeElement?.matches(':disabled'))
      menu.current?.querySelector<HTMLButtonElement>('button:enabled')?.focus()
  },[items])
  function invoke(run:()=>void){
    // Modal remembers its opener. Return focus to the durable rail button
    // before the transient menu disappears, without selecting a new host.
    close(true)
    run()
  }
  function entry({label,icon:Icon,disabled,run,group}:Item){
    return <button key={label} type="button" role="menuitem" aria-label={label} disabled={disabled} data-group={group}
      onClick={event=>{if(event.detail<=1)invoke(run)}}>
      <Icon size={16}/>{label}
    </button>
  }
  const actions:Item[]=[
    ...items.filter(item=>!item.group || item.group==='monitor'),
    ...(rename?[{label:'重命名',icon:Pencil,run:rename,group:'manage' as const}]:[]),
    ...items.filter(item=>item.group==='manage'),
    {label:'连接管理',icon:Settings2,run:manage,group:'manage'},
    ...items.filter(item=>item.group==='danger'),
  ]
  return createPortal(<div ref={menu} className="desk-host-menu" role="menu" aria-label="主机操作"
    onContextMenu={event=>event.preventDefault()} onKeyDown={event=>{
      event.stopPropagation()
      const {key}=event
      if(event.nativeEvent.isComposing||event.keyCode===229)return
      if(key==='Tab'||key==='Escape'){
        event.preventDefault()
        close(true)
        return
      }
      if(key==='Enter'||key===' '){
        if(event.repeat)event.preventDefault()
        return
      }
      const buttons=Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'))
      const i=buttons.indexOf(document.activeElement as HTMLButtonElement)
      const next=key==='Home'?0:key==='End'?buttons.length-1:key==='ArrowDown'?(i+1)%buttons.length:
        key==='ArrowUp'?(i+buttons.length-1)%buttons.length:-1
      if(next>=0){event.preventDefault();buttons[next]?.focus()}
    }}>
    <bdi title={name}>{name}</bdi>
    {actions.map((item,i)=>i>0&&actions[i-1].group!==item.group
      ? [<div key={'divider-'+item.group} role="separator"/>,entry(item)] : entry(item))}
  </div>,document.body)
}

function HostButton({name,items,rename,manage,external,...props}:HostButtonProps){
  const [anchor,open]=useState<Anchor>()
  const close=useCallback((restore=false)=>{
    if(restore&&anchor?.node.isConnected)anchor.node.focus({preventScroll:true})
    open(undefined)
  },[anchor])
  function show(node:HTMLButtonElement,x=0,y=0){
    const rect=node.getBoundingClientRect()
    open({node,x:x||rect.left+Math.min(54,rect.width/2),y:y||rect.top+rect.height/2})
  }
  // The top bar is also reachable in a split view with the sidebar hidden.
  // Reuse this host's actions and focus restoration for both entry points.
  useImperativeHandle(external,()=>show,[])
  return <>
    <button {...props} type="button" aria-label={name} aria-haspopup="menu" aria-expanded={!!anchor}
      onContextMenu={e=>{e.preventDefault();show(e.currentTarget,e.clientX,e.clientY)}}/>
    {anchor&&<HostMenu {...{anchor,name,items,rename,manage,close}}/>}
  </>
}

const FOLD_KEY='serverview.hosts.collapsed.v1'
const dateFormat=new Intl.DateTimeFormat('zh-CN',{dateStyle:'medium',timeStyle:'medium'})
function restoredFold(){
  try {return localStorage.getItem(FOLD_KEY)==='true'} catch {return false}
}
function model(host:Linked,feed?:Feed){
  const cards=feed?.frames.at(-1)?.raw?.gpus
  if(!cards?.length)return host.id==='local'?'Windows':host.user+' · SSH'
  const label=cards[0].name.replace(/^NVIDIA (?:GeForce )?/i,'').replace(/ Laptop GPU$/i,'')
  const gpu=cards.every(card=>card.name===cards[0].name)?label:'GPU'
  return host.id==='local'&&cards.length===1?'Windows · '+gpu:cards.length+' × '+gpu
}

export function HostRail({sources,feeds,current,refresh,numbers,duplicates,aliases,saved,labels,records,rename,choose,promote,manage,login,edit,canEdit,refs,action,localState,currentMenu}:Props){
  const [folded,setFolded]=useState(restoredFold)
  const list=useRef<HTMLDivElement>(null)
  const toggle=useRef<HTMLButtonElement>(null)
  const group=useId()
  const multi=!!refresh.multi
  const pinnedId=multi?'':refresh.primary
  const pinned=sources.filter(h=>h.id==='local').concat(sources.filter(h=>h.id===pinnedId))
  const others=sources.filter(h=>h.id!=='local'&&h.id!==pinnedId)
  const handoff=useRef('')
  const count=others.length+aliases.length+saved.length
  const remoteCount=count+Number(!!pinnedId)
  const canFold=remoteCount>1&&count>0
  const hidden=canFold&&folded
  const selectedHidden=hidden&&others.some(h=>h.id===current)
  const groupName=multi?'远程主机':'其他主机'
  const activeCount=multi?others.filter(h=>h.connected&&isRefreshing(refresh,h.id)).length:0
  const groupState=multi?refresh.uncertain?'待确认':refresh.switching?'切换中…':activeCount+' 台刷新中':''
  function fold(value:boolean){
    setFolded(value)
    try {localStorage.setItem(FOLD_KEY,String(value))} catch { /* Per-window fallback. */ }
  }
  useLayoutEffect(()=>{
    // Reveal a direct selection from the host picker without disturbing the
    // user's reading position on every incoming sample.
    const rail=list.current
    if(!rail)return
    if(multi)handoff.current=''
    if(handoff.current&&handoff.current===pinnedId){
      if(document.activeElement===document.body)rail.querySelector<HTMLButtonElement>('[data-primary=true]')?.focus({preventScroll:true})
      handoff.current=''
    }
    if(selectedHidden)toggle.current?.scrollIntoView({block:'nearest'})
    else rail.querySelector<HTMLElement>('[aria-pressed=true]')?.scrollIntoView({block:'nearest'})
  },[current,selectedHidden,pinnedId,multi])
  useLayoutEffect(()=>{
    const rail=list.current
    if(!rail)return
    // Short windows scroll the whole sidebar. Taller windows keep the
    // primary host fixed. Preserve the actual keyboard target across both.
    const observer=new ResizeObserver(()=>{
      const focused=document.activeElement
      if(focused instanceof HTMLElement&&rail.contains(focused))focused.scrollIntoView({block:'nearest'})
    })
    observer.observe(rail)
    return ()=>observer.disconnect()
  },[])

  function machine(h:Linked){
    const local=h.id==='local'
    const primary=!local && h.id===pinnedId
    const direct=!local && (multi||primary)
    const running=direct && h.connected && isRefreshing(refresh,h.id)
    const unavailable=!local && refreshBusy(refresh,h.id)
    const busy=unavailable && (!refresh.uncertain||!!refresh.pending)
    const i=h.railIndex??0
    const profile=records.find(item=>item.id===(h.profileId||h.nextProfileId))
    // An alias can be reassigned in another window. Keep this connection's
    // verified label until the parent adopts a matching alias reference.
    const name=hostLabel(h)
    const change=local||h.nextProfileId?undefined:()=>rename(h.alias?{kind:'ssh',alias:h.alias,name:h.name,peer:h}:
      profile?{kind:'saved',profile,name:h.name,peer:h}:{kind:'session',name:h.name,peer:h})
    const items:Item[]=[]
    const invoke=(key:HostAction)=>()=>action(h.id,key)
    if(!h.connected)items.push({label:'重新连接',icon:Plug,run:()=>login(h)})
    items.push({label:'查看监控',icon:Activity,run:invoke('overview')})
    if(h.connected){
      items.push({label:local?'浏览本机文件':'浏览远程文件',icon:FolderOpen,run:invoke('files')})
      items.push({label:local?'新建本机终端':'新建终端',icon:SquareTerminal,run:invoke('shell')})
    }
    const makePrimary=()=>{
      if(unavailable)return
      handoff.current=h.id
      promote(h.id)
    }
    if(local)items.push({label:localState.actionLabel,icon:localState.action==='pause'||localState.action==='retryPause'?Pause:Play,
      run:invoke(localState.action),disabled:localState.busy,group:'monitor'})
    else if(h.connected&&direct)items.push({label:running?'暂停刷新':'开启刷新',icon:running?Pause:Play,
      run:invoke(running?'pause':'resume'),disabled:unavailable,group:'monitor'})
    else if(h.connected)items.push({label:'设为刷新主机',icon:ArrowUpToLine,run:makePrimary,
      disabled:unavailable,group:'monitor'})
    items.push({label:'设备信息',icon:PcCase,run:invoke('device'),group:'monitor'})
    if(feeds[h.id])items.push({label:'采集详情',icon:Info,run:invoke('status'),group:'monitor'})
    if(canEdit&&!local&&(profile||!h.alias||!h.previousAlias&&refs.get(h.alias)))
      items.push({label:'编辑主机',icon:SquarePen,run:()=>edit(profile,h,profile?undefined:h.alias),group:'manage'})
    if(!local&&h.connected)items.push({label:'断开连接',icon:Unplug,run:invoke('disconnect'),group:'danger'})
    const hardware=model(h,feeds[h.id])
    const at=feeds[h.id]?.frames.at(-1)?.raw?.at
    const stamp=at===undefined?null:new Date(at)
    const interrupted=['interrupted','timeout','lost'].includes(feeds[h.id]?.status)
    const state=!h.connected?'已断开':busy?'切换中…':running?'刷新中':
      direct?refresh.uncertain?'待确认':interrupted?'采样中断':'已暂停':
      stamp?'快照 · '+stamp.toTimeString().slice(0,8):'已连接 · 未刷新'
    const sampling=local?localState.phase==='running':running
    const title=local?['本机',hardware,localState.label].join(' · '):[name,h.nextProfileId?'下次连接使用新配置':h.previousAlias&&'原 SSH 配置已变化',h.user,hardware,state,
      stamp&&!running&&Number.isFinite(stamp.getTime())?dateFormat.format(stamp):''].filter(Boolean).join(' · ')
    const item=<HostButton key={h.id} className="sv-machine" aria-pressed={h.id===current}
        data-primary={primary?'true':undefined} data-multi={multi&&!local?'true':undefined}
        data-refreshing={running?'true':undefined} aria-description={local?localState.label:state}
        title={title} name={name} onClick={()=>choose(h.id)}
        rename={change} items={items} manage={manage} external={current===h.id?currentMenu:undefined}>
      <span className="sv-machine-icon">{local?<Monitor size={18}/>:<><Server size={18}/><b>{String(i+1).padStart(2,'0')}</b></>}
        <i className={!h.connected?'offline':sampling?'online':'standby'}/></span>
      <div><strong>{name}</strong>
        <small>{h.nextProfileId?<>{state} · 原连接</>:h.previousAlias?<>{state} · 原配置已变</>:local?sampling?hardware:localState.label:direct?<><span className={running?'desk-rail-status':undefined}>{state}</span> · {hardware}</>:state}</small>
      </div>
      {running?<Activity className="desk-rail-pulse" size={16}/>:current===h.id&&<Check size={15}/>}
    </HostButton>
    if(direct||local||!h.connected)return item
    return <div className="desk-host-row" key={h.id}>
      {item}
      <button className="icon-btn sm desk-promote" type="button" aria-disabled={unavailable} aria-busy={busy}
        title={'将「'+name+'」设为刷新主机'} aria-label={'设为刷新主机 · '+name}
        onKeyDown={e=>{if(e.repeat&&(e.key===' '||e.key==='Enter'))e.preventDefault()}}
        onClick={makePrimary}>
        <ArrowUpToLine size={16}/>
      </button>
    </div>
  }
  const rows=[
    ...others.map(h=>({index:h.railIndex??0,item:machine(h)})),
    ...aliases.map(alias=>{
      const i=aliasNumber(numbers,alias)
      const label=labels.get(alias)??alias
      const name=catalogLabel(label,i,duplicates)
      const connect=()=>login(undefined,alias)
      const item=<HostButton key={'alias:'+(i??alias)} className="sv-machine desk-alias" name={name} manage={manage}
          rename={()=>rename({kind:'ssh',name:label,alias})} items={[{label:'连接主机',icon:Server,run:connect},
            ...canEdit&&refs.get(alias)?[{label:'编辑主机',icon:SquarePen,run:()=>edit(undefined,undefined,alias),group:'manage' as const}]:[]]}
          title={'使用 SSH 配置连接 '+name} onClick={connect}>
        <span className="sv-machine-icon"><Server size={18}/><b>{String(i+1).padStart(2,'0')}</b><i/></span>
        <div><strong>{name}</strong><small>SSH 配置</small></div>
      </HostButton>
      return {index:i,item}
    }),
    ...saved.map(s=>{
      const i=savedNumber(numbers,s.id)
      const name=catalogLabel(s.name,i,duplicates,s.address)
      const connect=()=>login(savedLink(s))
      const item=<HostButton key={'saved:'+s.id} className="sv-machine desk-alias" name={name} manage={manage}
          rename={()=>rename({kind:'saved',name:s.name,profile:s})}
          items={[{label:'连接主机',icon:Server,run:connect},{label:'编辑主机',icon:SquarePen,run:()=>edit(s),group:'manage'}]}
          title={name+' · '+s.user} onClick={connect}>
        <span className="sv-machine-icon"><Server size={18}/><b>{String(i+1).padStart(2,'0')}</b><i/></span>
        <div><strong>{name}</strong><small>{s.user} · SSH</small></div>
      </HostButton>
      return {index:i,item}
    }),
  ]
  // Keep configured and connected hosts in place even when a login finishes
  // out of order or an individual stream starts, pauses or reconnects.
  if(multi)rows.sort((a,b)=>a.index-b.index)
  return <div className="sv-machines desk-host-rail" ref={list}
    onClickCapture={e=>{
      // A promotion immediately reorders rows. A second click at the old
      // location must not activate a different host or open its login form.
      if(e.detail>1){e.preventDefault();e.stopPropagation()}
    }}>
    {pinned.map(machine)}
    {canFold&&<button type="button" ref={toggle} className="desk-host-fold"
        aria-label={groupName} aria-expanded={!folded} aria-controls={group} data-current={selectedHidden}
        aria-description={multi?count+' 台，'+groupState:undefined}
        title={(hidden?'展开':'收起')+groupName+'（'+count+'）'+groupState} onClick={()=>fold(!folded)}>
      <DisclosureTriangle/><span>{groupName}</span><b>{groupState||count}</b>
    </button>}
    <div className="desk-host-others" id={group} hidden={hidden}>
      {rows.map(row=>row.item)}
    </div>
  </div>
}
