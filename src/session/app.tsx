import { memo, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Activity, ChevronDown, CircleAlert, Folder, Moon, PanelLeft,
  PanelBottomClose, PcCase, Plus, RotateCw, Search, Settings2, SquareTerminal, Sun, UserRound, X,
} from 'lucide-react'
import { usePreferences } from '../shell/Preferences'
import { DeviceInfo, type LocalInventory } from './DeviceInfo'
import { DesktopSettings } from './DesktopSettings'
import { useSoftwareUpdates } from './updates'
import { UpdateNotice } from './SoftwareUpdate'
import { DesktopOptionsContext, loadOptions, mergeOptions, normalizeOptions, persistOptions, type DesktopOptions } from './options'
import { useTray } from './useTray'
import { useProcessActions } from './useProcessActions'
import { IconButton } from '../ui'
import { MonitorView as MonitorPanel } from './MonitorView'
import { isRefreshing, refreshBusy, type RefreshState } from './refresh'
import { WorkspaceRefresh } from './workspaceRefresh'
import { HostRail, type HostAction, type HostMenuTrigger } from './HostRail'
import { About } from './About'
import { emptyNumbers, loginNumber, moveAliasNumber, reserveNumbers } from './hostNumbers'
import { checkHostName, useAliasCatalog, type AliasList } from './aliasCatalog'
import { distinguishHosts, matchesAlias, nameKey, recentManual, suggestedName } from './hostNames'
import { RenameHost } from './RenameHost'
import type { HostListPosition, RenameTarget } from './renameTypes'
import { clearFeedDetails, initial, pauseFeed } from '../live/feed'
import { useFeedHistory, useLocalSampling } from './useFeedHistory'
import { hostLabel } from './display'
import { useDeviceViewer } from '../device'
import { RealFiles as FilesPanel } from './files'
import { TerminalWorkspace } from './TerminalWorkspace'
import { DesktopChannel, type ServerMessage } from './channel'
import { ConnectionForm, Connections, detailKey, savedLink, type Linked } from './Connect'
import { AliasProfile, type ProfileLookup } from './AliasProfile'
import { DisconnectHost } from './DisconnectHost'
import { ProfileEditor, type HostProfile } from './HostBook'
import { sameProfile, useHostStore } from './useHostStore'
import type { Peer, TerminalController } from './types'
import type { ToastFn } from '../types'
import mark from '../mark.svg?inline'
import './desktop.css'
import '../live/board.css'

const menu=[
  {key:'overview',name:'监控',Icon:Activity},
  {key:'files',name:'文件',Icon:Folder},
  {key:'shell',name:'终端',Icon:SquareTerminal},
] as const
type Page=typeof menu[number]['key']
type PageRequest={hostId:string;insertion?:{path:string;generation:number}}
type Dialog='status'|'device'|'settings'|'updates'|'connect'|'list'|'disconnect'|'profile'|'rename'|null
const LOCAL='local'
const localPeer:Linked={id:LOCAL,name:'本机',home:'',address:'',port:0,user:'',connected:true}
const RECENT_DISCONNECTED=12
// Keep inactive charts mounted for selection/scroll state. An unrelated
// host's poll must not redraw them. Never skip a visibility change, a
// privacy update or a changed feed (including lost or paused streams).
const MonitorView=memo(MonitorPanel,(a,b)=>!a.active&&!b.active&&!a.showDetails&&!b.showDetails&&a.feed===b.feed&&
  a.identity===b.identity&&a.extended===b.extended&&a.enabled===b.enabled)
const RealFiles=memo(FilesPanel)

// Stable references for the two long-lived workspace panels. Invocations
// always use the most recently committed host, scope and dialog state.
function usePanelAction<Args extends unknown[],R>(fn:(...args:Args)=>R) {
  const latest=useRef(fn)
  useLayoutEffect(()=>{latest.current=fn})
  return useCallback((...args:Args)=>latest.current(...args),[])
}
function Desktop(){
  const [api]=useState(()=>new DesktopChannel())
  const [page,show]=useState<Page>('overview')
  const [peers,setHosts]=useState<Linked[]>([])
  const [ready,setReady]=useState(false)
  const [version,setVersion]=useState('')
  const [hasInventory,setHasInventory]=useState(false)
  const readInventory=useCallback(()=>api.call<LocalInventory>('device.local'),[api])
  const [root,setRoot]=useState<string|null>(null)
  const [currentId,select]=useState(LOCAL)
  const currentMenu=useRef<HostMenuTrigger>(null)
  const [notice,announce]=useState<{message:string;tone:string}>()
  const [openRequest,requestOpen]=useState<PageRequest>()
  const [modal,dialog]=useState<Dialog>(null)
  const [detailHost,describe]=useState(LOCAL)
  const [edited,edit]=useState<Linked>()
  const [lookup,lookupProfile]=useState<ProfileLookup>()
  const ssh=useAliasCatalog(api,adoptAliases)
  const {labels,refs}=ssh.catalog
  const [renaming,renameTarget]=useState<{target:RenameTarget;revision:string;position?:HostListPosition;backToAlias?:string}>()
  const [resumeList,restoreList]=useState<HostListPosition>()
  useLayoutEffect(()=>{if(modal!=='list')restoreList(undefined)},[modal])
  const [renamingBusy,setRenamingBusy]=useState(false)
  const store=useHostStore(api,ssh.catalog,peers)
  const [savingConnections,setSavingConnections]=useState(0)
  // A saved override is valid only for the exact alias + source identity.
  // If the SSH file is edited externally, never redirect a new SSH target.
  const overridden=useMemo(()=>{
    const map=new Map<string,HostProfile>()
    for(const p of store.hosts){
      if(p.sourceAlias&&p.sourceRef&&refs.get(p.sourceAlias)===p.sourceRef)map.set(p.sourceAlias,p)
    }
    return map
  },[store.hosts,refs])
  const aliases=useMemo(()=>ssh.catalog.aliases.filter(a=>!overridden.has(a)),[ssh.catalog.aliases,overridden])
  const resolved=useMemo(()=>peers.map((h):Linked=>{
    const saved=store.hosts.find(s=>s.id===(h.profileId||h.nextProfileId))||
      (h.alias&&h.aliasRef&&refs.get(h.alias)===h.aliasRef?overridden.get(h.alias):undefined)
    if(saved){
      if(sameProfile(saved,h))return {...h,name:saved.name,keyMode:saved.keyMode,alias:undefined,aliasRef:undefined,
        profileId:saved.id,nextProfileId:undefined}
      // Retain the exact endpoint for sessions and transfers. Only a new,
      // user-confirmed login may use the replacement.
      return {...h,profileId:undefined,nextProfileId:saved.id}
    }
    if(h.alias&&h.aliasRef&&h.aliasRef!==refs.get(h.alias)){
      const duplicate=nameKey(labels.get(h.alias)??'')===nameKey(h.name)
      return {...h,previousAlias:duplicate?'same-label':'changed',nextProfileId:undefined,profileId:undefined}
    }
    return h.profileId||h.nextProfileId?{...h,profileId:undefined,nextProfileId:undefined}:h
  }),[store.hosts,peers,refs,labels,overridden])
  const availableAliases=useMemo(()=>aliases.filter(a=>!resolved.some(h=>matchesAlias(h,a,refs))),[aliases,resolved,refs])
  const unconnected=useMemo(()=>store.hosts.filter(s=>!resolved.some(h=>h.profileId===s.id&&sameProfile(s,h))),[store.hosts,resolved])
  const {hosts,duplicates}=useMemo(()=>distinguishHosts(resolved,[
    ...availableAliases.map(a=>labels.get(a)??a),...unconnected.map(h=>h.name),
  ]),[resolved,availableAliases,unconnected,labels])
  const [preferred,setPreferred]=useState('')
  const [closing,disconnect]=useState<Peer>()
  const [fatal,failed]=useState('')
  const [restoring,setRestoring]=useState(false)
  const canLoadBook=useRef(false)
  const canCheckCatalog=useRef(false)
  const restoredWindow=useRef<(()=>void)|null>(null)
  const [collapsed,collapse]=useState(false)
  const [options,setOptions]=useState(loadOptions)
  const [refresh,setRefresh]=useState<RefreshState>(()=>({primary:'',owner:'',uncertain:false,
    multi:options.multiRefresh,running:[],membershipVersion:0}))
  const {feeds,getFeed,setFeeds,view,visibility,update}=useFeedHistory(
    !!refresh.multi,page==='overview'?currentId:'',modal==='status'||modal==='device'?detailHost:'')
  const {updates,supported,badge,enable:enableUpdates}=useSoftwareUpdates(api,options.autoCheckUpdates,view.background)
  const [settingsDirty,markSettingsDirty]=useState(false)
  const pendingWork=useSyncExternalStore(api.watchWork,api.hasPendingWork)
  const unsavedOptions=useRef(false)
  const localAtStartup=useRef(options.localOnStartup)
  const [enabled,local]=useState(localAtStartup.current)
  const sampling=useRef(localAtStartup.current)
  const localEpoch=useRef(0)
  const requestedFiles=useRef(new Set<string>())
  const [loadingFiles,filePending]=useState<Set<string>>(new Set())
  const [changingDetails,setChangingDetails]=useState<Set<string>>(new Set())
  // Smaller than retaining histories. Explicit opt-outs survive eviction
  // of a disconnected chart, but never leave this window.
  const detailOptOut=useRef(new Set<string>())
  const [visited,see]=useState({files:false,shell:false})
  const [dirty,markDirty]=useState(false)
  const [jobs,setJobs]=useState(0)
  const [sessions,setSessions]=useState(0)
  const [visibleSessions,setVisibleSessions]=useState(0)
  const [activeSessions,setActiveSessions]=useState(0)
  const terminal=useRef<TerminalController>(null)
  const started=useRef(false)
  const [allocated,rememberNumbers]=useState(emptyNumbers)
  const numbers=useMemo(()=>reserveNumbers(allocated,aliases,store.hosts,hosts,refs),[allocated,aliases,store.hosts,hosts,refs])
  const defaultName=useMemo(()=>suggestedName({catalog:ssh.catalog,saved:store.hosts,peers:hosts},numbers.next),
    [ssh.catalog,store.hosts,hosts,numbers.next])
  useLayoutEffect(()=>{if(numbers!==allocated)rememberNumbers(numbers)},[numbers,allocated])
  const retryTimers=useRef(new Map<string,{timer:number;generation:number}>())
  const [restarting,showRestarts]=useState<Set<string>>(new Set())
  const localState=useLocalSampling(feeds[LOCAL],enabled,currentId===LOCAL&&page==='overview',view.background,restarting.has(LOCAL))
  const lost=useRef(new Set<string>())
  const toast=useCallback<ToastFn>((message,tone='info')=>announce({message,tone}),[])
  const setTerminalFont=useCallback((terminalFont:number)=>{
    setOptions(prev=>({...prev,terminalFont}))
    // A zoom change in this window must not overwrite other preferences
    // saved by a different open workbench.
    const previous=unsavedOptions.current?options:loadOptions()
    unsavedOptions.current=!persistOptions({...previous,terminalFont})
    if(unsavedOptions.current)toast('字号仅在本次运行中生效。','info')
  },[toast,options])
  const preferences=useMemo(()=>({options,setTerminalFont}),[options,setTerminalFont])
  const viewer=useDeviceViewer(page==='files',toast,markDirty)
  const look=usePreferences(toast)
  const host=hosts.find(h=>h.id===currentId)??null
  const account=host?.user||''
  const [remote]=useState(()=>new WorkspaceRefresh({
    call:api.call, render:setRefresh,
    start:(id,event,early)=>{
      update(id,event)
      for(const sample of early)update(id,sample)
    },
    freeze:id=>setFeeds(old=>old[id]?{...old,[id]:pauseFeed(old[id])}:old),
    warn:reason=>toast(reason,'error'),
    failure:(id,reason,primary)=>{
      if(lost.current.has(id))return
      if(primary)setFeeds(old=>{
        const feed=old[id]
        if(!feed||feed.id||feed.status==='lost')return old
        return {...old,[id]:{...feed,status:'interrupted'}}
      })
      toast(reason,'error')
    },
  },options.multiRefresh))
  const tray=useTray({api,options,remote,refresh,hosts,transfers:jobs,sessions:activeSessions,dark:look.dark,
    offline:!!fatal,toast,settings:()=>dialog('settings')})
  function adoptAliases(previous:AliasList,next:AliasList){
    // Labels can move between aliases. Transport IDs, terminal sessions,
    // process approvals and queued transfers never move between hosts.
    const moves=new Map<string,string>()
    for(const entry of previous.entries){
      if(!entry.ref||next.refs.has(entry.alias))continue
      const candidates=next.entries.filter(x=>x.ref===entry.ref&&!previous.refs.has(x.alias))
      if(candidates.length===1&&previous.entries.filter(x=>x.ref===entry.ref).length===1)
        moves.set(entry.alias,candidates[0].alias)
    }
    for(const [from,to] of moves){
      rememberNumbers(prior=>moveAliasNumber(prior,from,to))
      setPreferred(value=>value===from?to:value)
      const key=(alias:string)=>detailKey({alias,address:'',user:'',port:0})
      if(detailOptOut.current.delete(key(from)))detailOptOut.current.add(key(to))
    }
    setHosts(prior=>{
      let changed=false
      const updated=prior.map(peer=>{
        if(!peer.alias)return peer
        const alias=moves.get(peer.alias)||peer.alias
        const currentRef=next.refs.get(alias)
        const name=next.labels.get(alias)
        if(!name||(peer.aliasRef&&currentRef!==peer.aliasRef))return peer
        if(peer.name===name&&peer.alias===alias)return peer
        changed=true
        return {...peer,name,alias,aliasRef:currentRef}
      })
      return changed?updated:prior
    })
  }
  function openRename(target:RenameTarget,position?:HostListPosition){
    if(target.kind==='ssh'&&target.peer?.previousAlias){
      target={kind:'session',name:target.peer.name,peer:target.peer}
    }
    if(target.kind==='saved')store.start(target.profile)
    renameTarget({target,revision:ssh.catalog.revision,position})
    dialog('rename')
  }
  function dismissRename(name?:string){
    const prior=renaming?.position
    if(prior)restoreList({...prior,
      search:name&&prior.search.trim()?name:prior.search})
    if(renaming?.backToAlias)connect(undefined,renaming.backToAlias)
    else dialog(prior?'list':null)
    renameTarget(undefined)
  }
  async function saveRename(name:string){
    if(!renaming||renamingBusy)return
    const {target,revision}=renaming
    checkHostName(target,name,ssh.catalog,store.hosts,hosts)
    setRenamingBusy(true)
    try{
      if(target.kind==='ssh'){
        if(target.peer?.aliasRef&&target.peer.aliasRef!==refs.get(target.alias))
          throw new Error('该 SSH 别名已指向其他配置。请在连接管理中刷新并核对原主机。')
        await ssh.rename(target.alias,name,revision)
      }else if(target.kind==='saved'){
        const saved=await store.save({...target.profile,name},false)
        if(saved.profile?.id!==target.profile.id)throw new Error('保存结果不明确，请在连接管理中刷新配置。')
        setHosts(rows=>rows.map(h=>!h.alias&&h.profileId===target.profile.id&&sameProfile(target.profile,h)?{...h,name}:h))
      }else{
        if(!hosts.some(h=>h.id===target.peer.id&&(!h.alias||h.previousAlias)&&!h.profileId))
          throw new Error('原连接已变化，请重新选择主机。')
        setHosts(rows=>rows.map(h=>h.id===target.peer.id?{...h,name}:h))
      }
      dismissRename(name)
      toast(target.kind==='session'?'名称已更新，仅在本窗口生效':'已保存显示名称','success')
    }finally{setRenamingBusy(false)}
  }
  function reloadProfiles(){
    void ssh.load()
    if(canLoadBook.current)void store.reload()
  }
  const refreshLocalNames=useEffectEvent((checked=false)=>{
    if(!ready || modal || renamingBusy || api.unavailable)return
    if(!canCheckCatalog.current && !ssh.catalog.revision)return
    if(!checked && canCheckCatalog.current && !ssh.catalog.error && !store.error && !root && !hosts.some(h=>h.connected))
      return api.call<boolean>('catalog.changed')
    reloadProfiles()
  })
  useEffect(()=>{
    let sequence=0, focused=-1, fallback:number|undefined
    const refresh=async()=>{
      if(api.windowHidden)return
      const request=++sequence, generation=api.windowGeneration
      const check=refreshLocalNames()
      if(check && await check.catch(()=>true) && request===sequence &&
          !api.windowHidden && generation===api.windowGeneration)refreshLocalNames(true)
    }
    const focus=()=>{
      if(api.windowHidden)return
      focused=api.windowGeneration
      clearTimeout(fallback)
      void refresh()
    }
    // A tray restore can show the window without giving it keyboard
    // focus. A normal focus event takes precedence if both arrive.
    restoredWindow.current=()=>{
      if(!canCheckCatalog.current||focused===api.windowGeneration)return
      const revision=api.windowGeneration
      clearTimeout(fallback)
      fallback=window.setTimeout(()=>{
        if(revision===api.windowGeneration && !api.windowHidden)void refresh()
      },120)
    }
    window.addEventListener('focus',focus)
    return ()=>{
      sequence++
      clearTimeout(fallback)
      restoredWindow.current=null
      window.removeEventListener('focus',focus)
    }
  },[api])
  function saveSettings(value:DesktopOptions,replaceAll:boolean){
    const next=replaceAll||unsavedOptions.current?normalizeOptions(value):mergeOptions(options,value,loadOptions())
    look.save(look.prefs,replaceAll)
    // Merge other windows' preferences on disk, but only the switch the
    // user actually saw here may start or stop this window's subscriptions.
    const multiRefresh=value.multiRefresh===true
    remote.setMode(multiRefresh,currentId)
    setOptions({...next,multiRefresh})
    unsavedOptions.current=!persistOptions(next)
    if(unsavedOptions.current)toast('无法保存设置，更改仅本次生效。','info')
    close()
  }
  function releaseRetry(id:string) {
    const pending=retryTimers.current.get(id)
    if(!pending)return
    clearTimeout(pending.timer)
    retryTimers.current.delete(id)
    showRestarts(new Set(retryTimers.current.keys()))
  }
  function close(){dialog(null);disconnect(undefined);look.preview(null)}
  function connect(peer?:Linked,alias=''){
    if(api.unavailable){
      close()
      requestAnimationFrame(()=>document.querySelector<HTMLButtonElement>('.desk-bridge-error button')?.focus())
      toast('请先恢复连接组件，再连接主机。','error')
      return
    }
    if(peer?.nextProfileId&&!peer.connected){
      const updated=store.hosts.find(s=>s.id===peer?.nextProfileId)
      if(!updated){dialog('list');toast('连接配置已变化，请重新选择主机。','error');return}
      peer=savedLink(updated)
    }
    const saved=peer?.profileId&&store.hosts.find(h=>h.id===peer.profileId&&sameProfile(h,peer))
    const next=saved&&peer?{...peer,...saved,id:peer.id,fingerprint:saved.fingerprint||peer.fingerprint}:peer
    announce(undefined)
    edit(next);setPreferred(alias);dialog('connect')
  }
  function endProfile(){
    lookupProfile(undefined)
    dialog('list')
  }
  const receiveProfile=usePanelAction((request:ProfileLookup,record:HostProfile)=>{
    if(modal!=='profile'||lookup!==request)return
    if(!store.canSave||refs.get(request.alias)!==request.ref||overridden.has(request.alias)){
      endProfile()
      toast('SSH 配置已变化，请刷新主机列表后重新编辑。','error')
      return
    }
    const source=request.source&&peers.find(h=>h.id===request.source?.id&&h.alias===request.alias&&h.aliasRef===request.ref)
    store.start(record,source)
    lookupProfile(undefined)
  })
  function editProfile(record?:HostProfile,source?:Linked,alias?:string){
    if(!store.canSave){dialog('list');toast('主机配置还未加载，请刷新后再试。','error');return}
    if(alias){
      const ref=refs.get(alias)
      if(!ref||source?.aliasRef&&source.aliasRef!==ref||overridden.has(alias)){
        dialog('list')
        toast('SSH 配置已变化，请刷新主机列表后重新编辑。','error')
        return
      }
      lookupProfile({alias,ref,name:labels.get(alias)||alias,source})
    }else{
      lookupProfile(undefined)
      store.start(record,source)
    }
    dialog('profile')
  }
  async function saveProfile(profile:HostProfile,remove=false){
    const result=await store.save(profile,remove)
    setHosts(old=>old.map(h=>{
      if(h.id!==result.sourceId&&(!profile.id||(h.profileId!==profile.id&&h.nextProfileId!==profile.id)))return h
      if(!result.profile) {
        const name=h.alias&&h.aliasRef===refs.get(h.alias)?labels.get(h.alias)??h.alias:h.name
        return {...h,name,profileId:undefined,nextProfileId:undefined}
      }
      if(!sameProfile(result.profile,h))return {...h,profileId:undefined,nextProfileId:result.profile.id}
      return {...h,profileId:result.profile.id,nextProfileId:undefined,name:h.alias?h.name:result.profile.name}
    }))
    dialog('list')
    toast(remove?'已移除主机配置，现有连接不受影响':'主机配置已加密保存，下次连接时生效','success')
  }
  async function createProfile(profile:HostProfile,source?:Linked){
    setSavingConnections(n=>n+1)
    try{
      const previous=edited&&!edited.connected&&!edited.alias&&!edited.profileId&&sameProfile(profile,edited)?edited:recentManual(hosts,profile)
      const {profile:saved}=await store.create(profile,source,previous)
      if(!saved)throw new Error('未能确认保存结果，请在连接管理中刷新。')
      if(source){
        setHosts(rows=>rows.map(h=>h.id===source.id&&sameProfile(saved,h)&&h.name===source.name
          ?{...h,profileId:saved.id}:h))
        toast('已连接并加密保存主机资料','success')
      }else{
        if(previous)setHosts(rows=>rows.map(h=>h.id===previous.id&&!h.connected&&sameProfile(saved,h)
          ?{...h,name:saved.name,profileId:saved.id}:h))
        restoreList({search:'',row:previous?'peer:'+previous.id:'saved:'+saved.id,top:0,control:0})
        dialog('list')
        toast('主机已保存，未发起登录','success')
      }
    }finally{setSavingConnections(n=>n-1)}
  }
  function choose(id:string) {
    close()
    requestOpen(undefined)
    select(id)
  }
  function navigate(key:Page,request?:PageRequest){
    if(key!=='overview')see(old=>old[key]?old:{...old,[key]:true})
    requestOpen(request)
    show(key);announce(undefined)
    if(key==='shell'&&page==='shell'&&!request)terminal.current?.focus()
  }
  function hostAction(id:string,command:HostAction){
    const target=sources.find(h=>h.id===id)
    if(!target||modal||document.querySelector('dialog[open]'))return
    if(command==='device'){
      showDevice(id)
      return
    }
    if(command==='status'){
      if(feeds[id])openDetails(id)
      return
    }
    if(command==='overview'){
      select(id)
      navigate('overview')
      return
    }
    if(!target.connected||lost.current.has(id)){
      toast('连接已结束，请重新选择主机。','error')
      return
    }
    if(command==='files'||command==='shell'){
      select(id)
      navigate(command,{hostId:id})
      return
    }
    if(id===LOCAL){
      if(command==='pause')local(false)
      else if(command==='retryPause')requestLocal(false)
      else if(command==='resume')resumeLocal()
      else if(command==='retry')restart(target)
      return
    }
    if(command==='disconnect')stop(target)
    else if(command==='pause')remote.pause(id)
    else if(command==='resume'&&!refreshBusy(remote.state,id))remote.start(id)
  }
  const onConnected=usePanelAction((p:Linked,save?:HostProfile)=>{
    close()
    announce(undefined)
    requestOpen(undefined)
    const live=p.connected&&!api.unavailable&&!lost.current.has(p.id)
    if(live)api.adoptLogin(p.id)
    const superseded=(h:Linked)=>!h.connected&&h.address===p.address&&h.port===p.port&&h.user===p.user&&
      (!h.fingerprint||!p.fingerprint||h.fingerprint===p.fingerprint)&&
      (p.alias?p.alias===h.alias&&(!p.aliasRef||!h.aliasRef||p.aliasRef===h.aliasRef):
        p.profileId?p.profileId===h.profileId:!h.alias&&!h.profileId&&nameKey(h.name)===nameKey(p.name))
    // The compact sidebar identifies hosts by number. Keep the number
    // through reordering and reauthentication of the same SSH identity.
    const replaced=hosts.filter(superseded)
    const railIndex=replaced.find(h=>h.id===refresh.primary)?.railIndex??replaced[0]?.railIndex??loginNumber(numbers,p,hosts)
    const linked={...p,connected:live,railIndex}
    setHosts(old=>[linked,...old.filter(h=>h.id!==p.id&&!superseded(h))])
    select(p.id)
    setFeeds(old=>old[p.id]?old:{...old,[p.id]:{...initial,name:p.name,kind:'ssh',status:live?'waiting':'lost'}})
    if(live&&p.details===false)remote.details(p.id,false)
    remote.login(p.id,!hosts.some(h=>h.connected),replaced.map(h=>h.id),live)
    if(!live)toast('主机在连接完成前已断开','error')
    else if(save)void createProfile(save,linked).catch(error=>{
      toast('已连接，保存资料未成功。'+(error instanceof Error?error.message:'请在连接管理中重试。'),'error')
    })
  })
  const onEvent=useEffectEvent((event:ServerMessage)=>{
    switch(event.type){
      case 'capabilities':
        if(started.current)return
        started.current=true
        visibility(event.background===true)
        setReady(true)
        setVersion(event.version||'')
        setHasInventory(event.hardware===true)
        if(event.updates===true)enableUpdates()
        tray.setAvailable(event.tray===true)
        canLoadBook.current=!!event.book
        canCheckCatalog.current=!!event.catalogCheck
        reloadProfiles()
        break
      case 'update':updates.accept(event.state);break
      case 'window.visibility':
        visibility(event.background)
        if(!event.background)restoredWindow.current?.()
        break
      case 'trayAvailability':
        tray.setAvailable(event.available===true)
        if(!event.available)toast('托盘暂不可用，窗口已保留在任务栏。','info')
        break
      case 'tray':tray.receive(event);break
      case 'monitor':
        if(!lost.current.has(event.host)){
          const message=remote.sanitize(event.host,event.event)
          if(remote.receive(event.host,message,event.ticket))update(event.host,message)
        }
        break
      case 'disconnected':
        if(closing?.id===event.host&&modal==='disconnect'){
          close()
          toast(hostLabel(closing)+(event.intentional?' 已断开':' 连接已中断'),event.intentional?'success':'info')
        }
        requestOpen(value=>value?.hostId===event.host?undefined:value)
        remote.disconnected(event.host)
        lost.current.add(event.host)
        if(lost.current.size>128)lost.current.delete(lost.current.values().next().value!)
        setHosts(old=>{
          const ended=old.find(h=>h.id===event.host&&h.connected)
          if(!ended)return old
          return [...old.filter(h=>h.connected&&h!==ended),{...ended,connected:false},...old.filter(h=>!h.connected)]
        })
        setFeeds(old=>{
          const feed=old[event.host]
          if(!feed)return old
          return {...old,[event.host]:{...feed,previous:undefined,status:event.intentional?'stopped':'lost'}}
        })
        break
      case 'fatal':
        disconnect(undefined)
        requestOpen(undefined)
        remote.bridgeFailed()
        for(const h of hosts)lost.current.add(h.id)
        // The Windows folder grant belongs to the dead helper. A fresh
        // process must never be handed paths under the old grant.
        setRoot(null)
        dialog(value=>value==='connect'||value==='disconnect'?null:value)
        edit(undefined)
        setHosts(list=>list.map(h=>({...h,connected:false})))
        setFeeds(old=>Object.fromEntries(Object.entries(old).map(([id,feed])=>[id,id===LOCAL?feed:{...feed,previous:undefined,status:'lost'}])))
        failed(event.error);break
      default:
        if(event.type==='start'&&event.id>(retryTimers.current.get(LOCAL)?.generation??0))releaseRetry(LOCAL)
        if(event.type!=='sample'||sampling.current&&currentId===LOCAL&&page==='overview'&&(event.epoch===undefined||event.epoch===localEpoch.current))update(LOCAL,event)
    }
  })
  useEffect(()=>{
    api.directoryChanged=setRoot
    const detach=api.attach(value=>onEvent(value),localAtStartup.current)
    return ()=>{
      detach?.()
      remote.dispose()
      for(const pending of retryTimers.current.values())clearTimeout(pending.timer)
      retryTimers.current.clear()
    }
  },[api])
  const requestLocal=useCallback((active:boolean)=>{
    sampling.current=active
    const epoch=++localEpoch.current
    setFeeds(old=>{
      const f=old[LOCAL]
      if(!f||!['receiving','starting','waiting','unconfirmed'].includes(f.status))return old
      if(!active)return {...old,[LOCAL]:pauseFeed(f)}
      return {...old,[LOCAL]:{...f,status:'starting',waitingSince:performance.now(),breakNext:!!f.frames.length}}
    })
    void api.call<boolean>('local',{active,epoch}).then(confirmed=>{
      if(localEpoch.current!==epoch)return
      if(confirmed!==active)throw new Error('本机采样状态不符')
      if(!active)setFeeds(old=>{
        const f=old[LOCAL]
        return f?.status==='unconfirmed'?{...old,[LOCAL]:pauseFeed({...f,status:'starting'})}:old
      })
    }).catch(()=>{
      if(localEpoch.current!==epoch)return
      let uncertain=false
      setFeeds(old=>{
        const f=old[LOCAL]
        if(!f||!['receiving','starting','waiting'].includes(f.status))return old
        // A current-generation sample is stronger evidence than a delayed
        // timeout for the activation request which preceded it.
        if(active&&f.status==='receiving'&&!f.breakNext)return old
        uncertain=true
        return {...old,[LOCAL]:{...pauseFeed(f),status:'unconfirmed'}}
      })
      if(uncertain)toast(active?'本机采样状态未确认，请在本机监控中重试。':'本机暂停未确认，请右键本机重试暂停。','error')
    })
  },[api,setFeeds,toast])
  useLayoutEffect(()=>{
    if(!ready)return
    const active=currentId===LOCAL&&page==='overview'&&enabled
    if(sampling.current!==active)requestLocal(active)
  },[currentId,page,enabled,ready,requestLocal])
  const openFiles=useCallback((id:string)=>{
    const pending=requestedFiles.current
    if(pending.has(id)||lost.current.has(id))return
    pending.add(id)
    filePending(new Set(pending))
    const apply=(fields:{home:string;fileRoot?:'/';fileError?:string})=>{
      setHosts(old=>old.map(h=>h.id===id&&h.connected?{...h,...fields}:h))
    }
    void api.call<{home:string;fileRoot:'/'}>('files.retry',{host:id,absolute:true}).then(result=>{
      if(typeof result?.home!=='string'||!result.home.startsWith('/')||result.fileRoot!=='/')
        throw new Error('未收到有效的远程目录')
      apply({home:result.home,fileRoot:result.fileRoot,fileError:undefined})
    }).catch(err=>apply({home:'',fileRoot:undefined,fileError:err.message||'无法打开 SFTP'})).finally(()=>{
      pending.delete(id);filePending(new Set(pending))
    })
  },[api])
  useEffect(()=>{
    if(page==='files'&&host?.connected&&!host.home&&!host.fileError)openFiles(host.id)
  },[page,host,openFiles])
  useLayoutEffect(()=>{
    // Retain recent monitor snapshots after a host disconnects. Jobs have
    // their own pinned endpoints and terminal groups are retired immediately.
    let count=0
    const kept=peers.filter(h=>h.connected||h.id===currentId||h.id===refresh.primary||++count<=RECENT_DISCONNECTED)
    if(kept.length!==peers.length)setHosts(kept)
    const wanted=new Set([LOCAL,...kept.map(h=>h.id)])
    remote.retain(wanted)
    setFeeds(old=>Object.keys(old).every(id=>wanted.has(id))?old:
      Object.fromEntries(Object.entries(old).filter(([id])=>wanted.has(id))))
  },[peers,currentId,refresh.primary])
  useEffect(()=>{
    if(!notice)return
    const timer=setTimeout(()=>announce(undefined),notice.tone==='error'?6000:3000)
    return ()=>clearTimeout(timer)
  },[notice])
  useEffect(()=>{
    if(!jobs&&!dirty&&!renamingBusy&&!savingConnections)return
    const warn=(e:BeforeUnloadEvent)=>{e.preventDefault();e.returnValue=true}
    window.addEventListener('beforeunload',warn)
    return ()=>window.removeEventListener('beforeunload',warn)
  },[jobs,dirty,renamingBusy,savingConnections])
  function stop(h:Peer){
    if(!h.connected||h.id===LOCAL||lost.current.has(h.id)||api.unavailable||api.windowHidden||document.hidden)return
    disconnect(h);dialog('disconnect')
  }
  function showDevice(id:string){
    describe(id)
    dialog('device')
  }
  function openDetails(id:string){
    describe(id)
    dialog('status')
  }
  function resumeLocal(){
    select(LOCAL)
    local(true)
    navigate('overview')
  }
  function toggleLocal(){
    if(localState.action==='resume')resumeLocal()
    else if(localState.action==='retryPause')requestLocal(false)
    else local(false)
  }
  async function restartBridge(){
    if(!fatal||restoring)return
    setRestoring(true)
    try{
      if(await api.call<boolean>('bridge.restart')!==true||api.unavailable)throw new Error('暂未确认连接组件状态，请重试。')
      failed('')
      reloadProfiles()
      toast('连接组件已恢复。请重新连接主机或选择本机目录。','success')
    }catch(err){
      failed(err instanceof Error?err.message:'暂时无法恢复连接组件。')
    }finally{setRestoring(false)}
  }
  async function setMetrics(h:Linked,active:boolean){
    if(!h.connected||changingDetails.has(h.id))return
    setChangingDetails(old=>new Set([...old,h.id]))
    const showDetails=(value:boolean)=>{
      if(value)detailOptOut.current.delete(detailKey(h))
      else detailOptOut.current.add(detailKey(h))
      remote.details(h.id,value)
      if(!value)setFeeds(old=>old[h.id]?{...old,[h.id]:clearFeedDetails(old[h.id])}:old)
      setHosts(old=>old.map(p=>p.id===h.id?{...p,details:value}:p))
    }
    // Clear cached and in-flight private fields before waiting for the
    // bridge. A disconnect during this request must not bring them back.
    if(!active)showDetails(false)
    try{
      const value=await api.call<boolean>('monitor.details',{host:h.id,active})
      if(lost.current.has(h.id))return
      if(value!==active)throw new Error('未能更改采集设置')
      if(active)showDetails(true)
    }catch(error){
      if(lost.current.has(h.id))return
      if(!active)showDetails(h.details!==false)
      toast('采集设置未生效，请检查连接后重试。','error')
      throw error
    }finally{
      setChangingDetails(old=>{const next=new Set(old);next.delete(h.id);return next})
    }
  }
  function startRefresh(id:string){
    const current=remote.state
    if(refreshBusy(current,id)||!hosts.some(h=>h.id===id&&h.connected))return
    if(current.multi||id===current.primary)remote.start(id)
    else remote.promote(id)
  }
  function restart(h:Linked){
    if(!h.connected){connect(h);return}
    if(h.id!==LOCAL){startRefresh(h.id);return}
    if(retryTimers.current.has(h.id))return
    if(localState.action==='retryPause'){requestLocal(false);return}
    resumeLocal()
    if(feeds[LOCAL]?.status==='unconfirmed'||localState.phase==='waitingTimeout'){
      requestLocal(true)
      return
    }
    const pending={generation:feeds[h.id]?.id||0,timer:window.setTimeout(()=>{
      releaseRetry(h.id);toast(h.name+' 未返回新的采集状态，请检查连接。','error')
    },20000)}
    retryTimers.current.set(h.id,pending)
    showRestarts(new Set(retryTimers.current.keys()))
    sampling.current=true
    const epoch=++localEpoch.current
    const request=api.call('local',{active:true,restart:true,epoch})
    void request.catch(err=>{
      if(retryTimers.current.get(h.id)!==pending)return
      releaseRetry(h.id)
      if(epoch===localEpoch.current)toast(err.message,'error')
    })
  }
  function insert(id:string,path:string){
    if(id!==currentId||!hosts.some(h=>h.id===id&&h.connected)){toast('源主机已切换或断开，未插入路径。','error');return}
    if(page!=='files'||modal||api.windowHidden||document.hidden||api.unavailable||lost.current.has(id)){
      toast('窗口或目标主机已变化，未插入路径。请重新选择。','error')
      return
    }
    navigate('shell',{hostId:id,insertion:{path,generation:api.windowGeneration}})
  }
  // Native file checks can finish just before a paint. An animation frame
  // does not guarantee that the selected terminal has mounted. Consume the
  // one-shot review after its imperative handle is attached, never on retry.
  useLayoutEffect(()=>{
    if(!openRequest?.insertion)return
    const {hostId,insertion}=openRequest
    requestOpen(undefined)
    const target=terminal.current
    if(!target||page!=='shell'||hostId!==currentId||!host?.connected||lost.current.has(hostId)||
       api.unavailable||api.windowHidden||api.windowGeneration!==insertion.generation||document.hidden||modal){
      toast('窗口或目标主机已变化，未插入路径。请重新选择。','error')
      return
    }
    target.confirmInsert(hostId,insertion.path)
  },[openRequest,page,currentId,host,api,modal,toast])
  const props={host,hosts,toast,onConnect:usePanelAction(()=>connect())}
  const openDevice=usePanelAction(viewer.open)
  const connectTerminal=usePanelAction(()=>connect(host&&!host.connected?host:undefined))
  const locateTerminal=usePanelAction((id:string)=>{
    if(!api.unavailable&&(id===LOCAL||hosts.some(h=>h.id===id&&h.connected&&!lost.current.has(id)))){
      choose(id)
      navigate('shell')
    }else toast('该主机已断开，未切换终端。','error')
  })
  const insertPath=usePanelAction(insert)
  const manageHosts=useCallback(()=>dialog('list'),[])
  const retryFiles=useCallback(()=>openFiles(currentId),[openFiles,currentId])
  const sources=useMemo(()=>[...hosts,localPeer],[hosts])
  const described=modal==='device'?sources.find(h=>h.id===detailHost):undefined
  const ownerIndex=hosts.findIndex(h=>h.id===refresh.owner&&h.connected&&!refresh.uncertain)
  const ownerName=ownerIndex<0?undefined:hostLabel(hosts[ownerIndex])
  const settingsOpen=modal==='settings'||modal==='updates'
  const keeperId=settingsOpen&&refresh.multi?remote.singleKeeper(currentId):''
  const keeper=keeperId?hosts.find(h=>h.id===keeperId&&h.connected):undefined
  const processSource=useCallback((id:string)=>{
    if(id!==LOCAL){
      const state=remote.state
      if(!isRefreshing(state,id)||refreshBusy(state,id))return
    }
    return getFeed(id)
  },[getFeed,remote])
  const processFeed=feeds[currentId]
  const processActions=useProcessActions(api,currentId,host?hostLabel(host):'本机',account,
    processFeed,host?0:localEpoch.current,
    !view.background && page==='overview' && processFeed?.status==='receiving' && !processFeed.breakNext &&
    (currentId===LOCAL ? localState.phase==='running' : !!host?.connected && host.details!==false &&
      !changingDetails.has(currentId) && !refreshBusy(refresh,currentId) && isRefreshing(refresh,currentId)),processSource)
  const details=()=>{if(feeds[currentId]&&page==='overview')openDetails(currentId);else dialog('list')}
  const localBadge=localState.phase==='running'?'online':
    ['ended','stale','waitingTimeout','unconfirmed'].includes(localState.phase)?'interrupted':'idle'
  const updateBlocked = dirty ? '请先保存或放弃文件草稿。'
    : jobs ? '请等待文件传输完成，或在文件页取消传输。'
    : activeSessions ? '请先在终端页关闭所有正在运行的会话和分屏。'
    : sessions ? '请先在终端页关闭已结束的会话，保留的回看会随重启清除。'
    : settingsDirty ? '请先保存设置或取消更改。'
    : unsavedOptions.current ? '设置未能写入本机，请重新保存设置或手动更新。'
    : pendingWork || renamingBusy || savingConnections || restoring || loadingFiles.size || changingDetails.size ||
      refresh.pending || refresh.switching || refresh.changing?.length || modal&&!settingsOpen
      ? '仍有操作未完成，请稍后重试。' : ''
  const settingsTitle=badge==='restored'?'设置 · 更新失败，已恢复原版本':badge?'设置 · 有可用更新':'设置'
  return <DesktopOptionsContext.Provider value={preferences}><div className={'sv-workspace desk'+(collapsed?' is-collapsed':'')}
      data-dirty={dirty||renamingBusy||savingConnections>0} data-connected={activeSessions>0||hosts.some(h=>h.connected)}
      data-terminal-history={sessions>0} data-transferring={jobs>0} data-update-busy={!!updateBlocked}>
    <aside className="sv-side">
      <div className="sv-brand"><img src={mark} alt="" width={33} height={33}/><span>Serverview</span></div>
      <nav className="sv-pages" aria-label="工作区">
        {menu.map(({key,name,Icon})=>{
          const n=key==='shell'?visibleSessions:key==='files'?jobs:0
          return <button type="button" className="sv-nav" key={key}
            title={name} aria-label={name}
            aria-current={page===key?'page':undefined} onClick={()=>navigate(key)}><Icon size={19}/><span>{name}</span>
            {n>0&&<span className="sv-nav-count">{n}</span>}</button>
        })}
      </nav>
      <div className="sv-side-list">
        <div className="sv-side-heading"><span>主机</span>
          <IconButton className="sm sv-search-host" label="连接管理" onClick={()=>dialog('list')}><Search size={15}/></IconButton>
          <IconButton className="sm" label="连接服务器" disabled={!!fatal} onClick={()=>connect()}><Plus size={18}/></IconButton>
        </div>
        <HostRail sources={sources} feeds={feeds} current={currentId} refresh={refresh} numbers={numbers} duplicates={duplicates}
          labels={labels} records={store.hosts} rename={openRename}
          aliases={availableAliases} saved={unconnected} choose={choose} action={hostAction} localState={localState} currentMenu={currentMenu}
          promote={id=>{choose(id);startRefresh(id)}} manage={()=>dialog('list')}
          login={connect} edit={editProfile} canEdit={store.canSave} refs={refs}/>
      </div>
      <div className="sv-side-bottom">
        <button className="sv-nav" aria-label="设置" title={settingsTitle} data-update-badge={badge||undefined} onClick={()=>dialog('settings')}><Settings2 size={18}/><span>设置</span></button>
      </div>
    </aside>
    <header className="sv-top">
      <IconButton className="sv-side-switch" label={collapsed?'展开侧栏':'收起侧栏'} onClick={()=>collapse(v=>!v)}><PanelLeft size={18}/></IconButton>
      <div className="sv-mobile-brand"><img src={mark} alt="" width={30} height={30}/></div>
      <div className="sv-separator"/>
      <button className="sv-current-host" title="管理连接 · 右键查看主机操作" onClick={manageHosts}
        onContextMenu={e=>{e.preventDefault();currentMenu.current?.(e.currentTarget,e.clientX,e.clientY)}}>
        <span>{host?hostLabel(host):'本机'}</span><ChevronDown size={15}/>
      </button>
      {account&&<span className="sv-address" title={account}><UserRound size={15}/><bdi>{account}</bdi></span>}
      <button className={'sv-connect-state '+(host?host.connected?'online':'offline':localBadge)} onClick={details}
        title={(host?'':localState.label+' · ')+(page==='overview'?'查看采集详情':'查看连接管理')}><i/>
        {host?host.connected?'已连接':'已断开':'Windows'}
      </button>
      <div className="sv-top-tools">
        <button type="button" className="btn desk-specs-open" aria-label="设备信息" title="设备信息 · 查看当前主机的硬件规格与可用容量"
          onClick={()=>showDevice(currentId)}><PcCase size={16}/><span>设备信息</span></button>
        <button className="btn primary desk-add" aria-label="连接主机" disabled={!!fatal} onClick={()=>connect()} title={fatal?'请先恢复连接组件':'连接主机'}><Plus size={15}/><span>连接主机</span></button>
        <div className="sv-separator"/>
        <IconButton label={look.dark?'切换至浅色':'切换至深色'} onClick={()=>look.save({...look.prefs,theme:look.dark?'light':'dark'})}>{look.dark?<Sun size={18}/>:<Moon size={18}/>}</IconButton>
        {tray.available&&<IconButton className="desk-hide-tray" label="收起到托盘" onClick={tray.hide}><PanelBottomClose size={17}/></IconButton>}
        <IconButton className="sv-mobile-settings" label="设置" title={settingsTitle} data-update-badge={badge||undefined} onClick={()=>dialog('settings')}><Settings2 size={18}/></IconButton>
      </div>
    </header>
    <main className="sv-main">
      {fatal&&<div className="desk-error desk-bridge-error" role="alert">
        <CircleAlert size={17}/>
        <span>{fatal}<span className="desk-bridge-note"> 已有会话和传输不会自动重启。</span></span>
        <button type="button" className="btn sm" disabled={restoring} onClick={()=>void restartBridge()}>
          <RotateCw size={14} className={restoring?'sv-spin':''}/>{restoring?'正在恢复…':'恢复连接组件'}
        </button>
      </div>}
      <div className="sv-page" id="page-monitor" hidden={page!=='overview'}>
        {refresh.uncertain&&!fatal&&<div className="desk-error" role="alert">
          <CircleAlert size={18}/>远程刷新状态待确认。<button className="btn sm" disabled={!!refresh.pending}
            onClick={()=>remote.reconcile()}>停止远程刷新</button>
        </div>}
        {sources.filter(h=>feeds[h.id]).map(h=><MonitorView key={h.id} feed={feeds[h.id]} name={hostLabel(h)} local={h.id===LOCAL}
          processActions={h.id===currentId?processActions:undefined} localState={h.id===LOCAL?localState:undefined}
          identity={h.id===LOCAL?'local':JSON.stringify([h.fingerprint,h.user,h.address,h.port])}
          extended={h.details!==false} changing={changingDetails.has(h.id)}
          change={h.id!==LOCAL&&h.connected?active=>setMetrics(h,active):undefined}
          refresh={h.id===LOCAL?undefined:{
            multi:!!refresh.multi,
            running:isRefreshing(refresh,h.id),
            busy:refreshBusy(refresh,h.id),
            ownerName:h.id!==refresh.owner?ownerName:undefined,
            primary:!!refresh.multi||h.id===refresh.primary,
            onStart:()=>startRefresh(h.id),
            onPause:()=>remote.pause(h.id),
          }}
          restarting={h.id===LOCAL?restarting.has(h.id):refresh.multi?!!refresh.changing?.includes(h.id):refresh.pending?.target===h.id}
          restart={()=>restart(h)}
          showDetails={modal==='status'&&h.id===detailHost} onDetails={value=>value?openDetails(h.id):dialog(null)}
          enabled={h.id===LOCAL?enabled:h.connected} toggle={()=>h.id===LOCAL?toggleLocal():stop(h)}
          active={currentId===h.id&&page==='overview'} background={view.background}/>)}
      </div>
        <div className="sv-page" id="page-files" hidden={page!=='files'}>
          {visited.files&&<RealFiles {...props} active={page==='files'} openRequest={page==='files'?openRequest:undefined} api={api.files} localRoot={root} onOpenDevice={openDevice} onEditorDirtyChange={markDirty}
            onRetryFiles={host?.connected?retryFiles:undefined} retryingFiles={loadingFiles.has(currentId)}
            onTransferCount={setJobs} onInsertPath={insertPath}/>}
          {viewer.element}
        </div>
        <div className="sv-page" id="page-terminal" hidden={page!=='shell'}>
          {visited.shell&&<TerminalWorkspace active={page==='shell'} current={currentId} hosts={sources}
            controller={terminal} api={api.pty} toast={toast} unavailable={!!fatal} onLocate={locateTerminal}
            openRequest={page==='shell'&&!openRequest?.insertion?openRequest:undefined} onConnect={connectTerminal} onManage={manageHosts}
            onSessionCount={setSessions} onActiveSessionCount={setActiveSessions} onVisibleCount={setVisibleSessions}/>}
        </div>
    </main>
    {settingsOpen&&<DesktopSettings prefs={look.prefs} onPreview={look.preview} onClose={close} onDraft={markSettingsDirty}
        software={supported?{controller:updates,current:version,badge,start:modal==='updates',blocked:updateBlocked,connected:hosts.some(h=>h.connected)}:undefined}
        options={options} singleKeeper={keeper?hostLabel(keeper):undefined} trayAvailable={tray.available} extra={<About api={api} version={version}/>} onSave={saveSettings}/>}
    {modal==='device'&&<DeviceInfo key={detailHost} name={described?hostLabel(described):'主机已移除'}
      local={detailHost===LOCAL} connected={!!described?.connected} enabled={described?.details!==false}
      readInventory={detailHost===LOCAL&&hasInventory?readInventory:undefined}
      feed={described?feeds[detailHost]:undefined}
      busy={detailHost!==LOCAL&&refreshBusy(refresh,detailHost)}
      running={detailHost===LOCAL?localState.phase==='running':isRefreshing(refresh,detailHost)}
      details={described&&feeds[detailHost]?()=>openDetails(detailHost):undefined} close={()=>dialog(null)}/>}
    {modal==='list'&&<Connections peers={hosts} aliases={availableAliases} numbers={numbers} duplicates={duplicates}
        labels={labels} rename={openRename} resume={resumeList} aliasError={ssh.catalog.error}
        refresh={refresh}
        book={store.available?{hosts:store.hosts,error:store.error,reload:reloadProfiles,edit:editProfile,refs}:undefined}
        onClose={close} onSelect={choose} onConnect={connect} onDisconnect={stop}/>}
    {modal==='profile'&&lookup&&<AliasProfile request={lookup} api={api} onReady={receiveProfile} onCancel={endProfile}/>}
    {modal==='profile'&&!lookup&&<ProfileEditor profile={store.profile} onClose={endProfile}
      onSave={h=>saveProfile(h)} onRemove={store.profile?.id?h=>saveProfile(h,true):undefined}/>}
    {modal==='rename'&&renaming&&<RenameHost target={renaming.target} onClose={()=>dismissRename()} save={saveRename}/>}
    {modal==='connect'&&<ConnectionForm channel={api} numbers={numbers} duplicates={duplicates} aliases={aliases} labels={labels} refs={refs} preferred={preferred} peers={hosts}
      defaultName={defaultName} saved={store.hosts} onSaveOnly={store.canSave?createProfile:undefined} onSwitch={choose} onEdit={store.canSave?editProfile:undefined} onManage={manageHosts}
      detailsAllowed={key=>options.collectDetails&&!detailOptOut.current.has(key)}
      onRenameAlias={alias=>{
        renameTarget({target:{kind:'ssh',alias,name:labels.get(alias)??alias},revision:ssh.catalog.revision,backToAlias:alias})
        dialog('rename')
      }}
      onConnected={onConnected} onClose={close} known={edited}/>}
    {modal==='disconnect'&&closing&&<DisconnectHost key={closing.id} api={api} target={closing} onClose={close}
      active={()=>!lost.current.has(closing.id)&&hosts.some(h=>h.connected&&h.id===closing.id)}/>}
    {supported&&<UpdateNotice updates={updates} visible={!modal&&!notice&&!view.background&&page!=='shell'}
      open={()=>{if(!document.querySelector('dialog[open]'))dialog('updates')}}/>}
    {notice&&<div role="status" className={'sv-toast '+notice.tone}><span>{notice.message}</span>
      <IconButton className="sm" label="关闭提示" onClick={()=>announce(undefined)}><X size={14}/></IconButton>
    </div>}
  </div></DesktopOptionsContext.Provider>
}

createRoot(document.getElementById('root')!).render(<Desktop/>)


