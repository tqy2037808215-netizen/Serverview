import { useEffect, useLayoutEffect, useRef, useState, type ReactElement, type RefObject } from 'react'
import { CircleAlert, CircleCheck, Fingerprint, KeyRound, LockKeyhole, Monitor, Pencil, Plus, RefreshCw, Save, Search, Server, Settings2, ShieldCheck, Unplug } from 'lucide-react'
import { IconButton, Modal } from '../ui'
import { FileName } from '../files/controls'
import { hostAddress, pastedEndpoint, validateProfile, type HostProfile } from './HostBook'
import { matchesAlias, nameConflict, nameIssue, nameKey, recentManual } from './hostNames'
import { SaveConnection, type SaveMode } from './SaveConnection'
import type { DesktopChannel, IdentityCheck } from './channel'
import type { Peer } from './types'
import type { HostListPosition, RenameTarget } from './renameTypes'
import { hostLabel, catalogLabel } from './display'
import { aliasNumber, savedNumber, type HostNumbers } from './hostNumbers'
import { isRefreshing, refreshBusy, type RefreshState } from './refresh'
import './connect.css'

export type Linked = Peer & {alias?:string;aliasRef?:string;details?:boolean;keyMode?:boolean;profileId?:string;nextProfileId?:string}
export function detailKey({alias,address,port,user}:Pick<Linked,'alias'|'address'|'port'|'user'>){
  return alias ? JSON.stringify(['ssh',alias.toLowerCase()]) :
    JSON.stringify(['login',address.replace(/^\[|\]$/g,'').toLowerCase(),port,user])
}
export const savedLink=(h:HostProfile):Linked=>({...h,profileId:h.id,id:'saved:'+h.id,home:'',connected:false})
export const endpoint = (h:Peer)=>h.user+'@'+ (h.address.includes(':')?'['+h.address+']':h.address) + (h.port===22?'':':'+h.port)
const loginAddress = (user:string,address:string,port:number) => user+'@'+(address.includes(':')?'['+address+']':address)+':'+port
const validPin = (pin:unknown):pin is string=>typeof pin==='string'&&/^SHA256:[A-Za-z0-9+/]{43}$/.test(pin)
// Mirror the native connection and host book ceilings. The bridge is still
// responsible for pending attempts and concurrent updates from other windows.
const MAX_ONLINE=12
const MAX_SAVED=100

/** Keep the active control in view as the dialog reflows, without taking
 * focus away from other controls or moving the user's manual scroll. */
function revealWithin(area:HTMLElement,control:HTMLElement){
  if(!control.getClientRects().length)return
  const view=area.getBoundingClientRect()
  const field=control.getBoundingClientRect()
  const label=(control.closest('label')??control).getBoundingClientRect()
  const hint=control.getAttribute('aria-invalid')==='true'?area.querySelector('#sv-connect-error'):null
  const top=label.top-5
  const bottom=(hint?.getBoundingClientRect().bottom??field.bottom)+5
  if(field.height>view.height){
    area.scrollTop+=field.top-view.top
    return
  }
  const start=bottom-top<=view.height?top:field.top-3
  area.scrollTop+=Math.min(start-view.top,Math.max(0,bottom-view.bottom))
}

function useVisibleFocus(content:RefObject<HTMLElement|null>,feedback?:RefObject<HTMLElement|null>){
  useLayoutEffect(()=>{
    const panel=content.current
    const view=panel?.closest<HTMLElement>('.sv-dialog-body')
    if(!panel||!view)return
    const area=feedback?view:panel
    const observer=new ResizeObserver(()=>{
      const active=document.activeElement
      if(active instanceof HTMLElement&&panel.contains(active))revealWithin(area,active)
      else if(feedback?.current)revealWithin(area,feedback.current)
    })
    observer.observe(view)
    observer.observe(panel)
    return ()=>observer.disconnect()
  },[content,feedback])
}

type LoginField = 'address'|'port'|'name'|'user'|'privateKey'|'password'
type Props = {
  channel: DesktopChannel
  numbers:HostNumbers
  duplicates:ReadonlySet<string>
  aliases:string[]
  labels:ReadonlyMap<string,string>
  refs:ReadonlyMap<string,string>
  preferred:string
  peers:Linked[]
  detailsAllowed:(key:string)=>boolean
  known?:Linked
  saved:HostProfile[]
  defaultName:string
  onSaveOnly?:(profile:HostProfile)=>Promise<void>
  onSwitch:(id:string)=>void
  onEdit?:(profile:HostProfile)=>void
  onManage:()=>void
  onRenameAlias:(alias:string)=>void
  onConnected:(peer:Linked,save?:HostProfile)=>void
  onClose:()=>void
}
export function ConnectionForm({channel,numbers,duplicates,known,aliases,labels,refs,preferred,peers,saved,defaultName,onSaveOnly,onSwitch,onEdit,onManage,onRenameAlias,
  detailsAllowed,onConnected,onClose}:Props){
  const [fingerprint,ask]=useState<IdentityCheck|null>(null)
  const onlineAlias=(name:string)=>peers.find(h=>h.connected&&matchesAlias(h,name,refs))
  const firstUnused=aliases.find(a=>!onlineAlias(a))
  const profile=known?.profileId?saved.find(h=>h.id===known.profileId):undefined
  const pinnedForm=!!known?.profileId&&!known.alias
  const profileChanged=pinnedForm&&(!profile||profile.address!==known.address||profile.user!==known.user||
    profile.port!==known.port||profile.name!==known.name||!!profile.fingerprint&&profile.fingerprint!==known.fingerprint)
  const staleSource=!!known?.alias&&(!aliases.includes(known.alias)||
    !!known.aliasRef&&known.aliasRef!==refs.get(known.alias))
  const [manual,changeMode]=useState(known?!known.alias:!preferred&&!firstUnused)
  const [keyMode,setKeyMode]=useState(known?.keyMode??false)
  const [file,setFile]=useState<{token:string;name:string}|null>(null)
  // Bind the credential field to the choice the user actually saw, never
  // to a same-spelled alias supplied later by an outstanding list refresh.
  const [selection,select]=useState(()=>{
    const alias=staleSource?'':known?.alias||preferred||firstUnused||aliases[0]||''
    return {alias,ref:refs.get(alias),invalid:staleSource}
  })
  const alias=selection.alias
  const online=manual?profile&&!profileChanged&&peers.find(h=>h.connected&&h.profileId===profile.id):onlineAlias(alias)
  const atLimit=!online&&peers.filter(h=>h.connected).length>=MAX_ONLINE
  const bookFull=manual&&!pinnedForm&&!!onSaveOnly&&saved.length>=MAX_SAVED
  // A local SSH alias changed destinations outside this window. Unlike a
  // manual profile, it does not reveal the new address before authentication.
  const changedTarget=!manual&&!online&&peers.find(h=>h.connected&&h.alias===alias&&h.previousAlias==='same-label')
  const profileLabel=profile?catalogLabel(profile.name,savedNumber(numbers,profile.id),duplicates,profile.address):undefined
  const aliasLabel=(a:string)=>catalogLabel(labels.get(a)??a,aliasNumber(numbers,a),duplicates)
  const aliasOption=(a:string)=>{
    const label=aliasLabel(a)
    return label+(label!==a?' · '+a:'')+(onlineAlias(a)?' · 已连接':'')
  }
  const replaced=!!alias&&(!refs.has(alias)||selection.ref!==refs.get(alias))
  const needsSelection=!manual&&(replaced||selection.invalid||staleSource&&alias===known?.alias)
  function chooseAlias(value:string){
    if(secret.current)secret.current.value=''
    select({alias:value,ref:refs.get(value),invalid:false})
  }
  const [draft,saveDraft]=useState(()=>({
    name:known?.name??'',user:known?.user??'',address:known?.address??'',port:String(known?.port??22),
  }))
  const [testing,testMode]=useState(false)
  const [saveAfterLogin,remember]=useState(false)
  const [persisting,markSaving]=useState(false)
  const saving=useRef(false)
  const [tested,report]=useState<{pin:string}>()
  const verified=useRef<{target:string;pin:string}|null>(null)
  const fields=useRef<HTMLFormElement>(null)
  const aliasPicker=useRef<HTMLSelectElement>(null)
  const resultView=useRef<HTMLDivElement>(null)
  useVisibleFocus(fields,resultView)
  const pinView=useRef<HTMLElement>(null)
  const [pending,busy]=useState(false)
  const [accepting,accept]=useState(false)
  const [reviewed,armApproval]=useState('')
  const challengeWindow=useRef(-1)
  const [error,setError]=useState<{message:string;field?:LoginField}>()
  function issue(message:string,field?:LoginField){
    setError(message?{message,field}:undefined)
  }
  const invalid=(field:LoginField)=>error?.field===field?
    {'aria-invalid':true as const,'aria-describedby':'sv-connect-error'}:{}
  const feedback=(...names:LoginField[])=>error?.field&&names.includes(error.field)&&
    <p id="sv-connect-error" role="alert" className="sv-issue desk-field-error" data-field={error.field}>
      <CircleAlert size={14}/><span>{error.message}</span>
    </p>
  const switchTarget=manual?profile?.id:alias
  const lastOnline=useRef<string|undefined>(undefined)
  const [filled,showFilled]=useState(false)
  const current=useRef('')
  const challenge=useRef<{token:string;pin:string;expected:string;accepted:boolean;name:string;endpoint:string}|null>(null)
  const secret=useRef<HTMLInputElement>(null)
  const picker=useRef(0)
  const [choosing,waiting]=useState(false)
  useLayoutEffect(()=>()=>{picker.current++;cancelOpening()},[channel])
  function clearCredential(){
    picker.current++
    waiting(false)
    setFile(null)
    if(secret.current)secret.current.value=''
  }
  function fillEndpoint(field:HTMLInputElement,text:string) {
    if (!manual || pending || pinnedForm || saving.current) return false
    const parsed=pastedEndpoint(text)
    const form=fields.current
    if (!parsed || !form) return false
    const user=form.elements.namedItem('user')
    const port=form.elements.namedItem('port')
    if (!(user instanceof HTMLInputElement && port instanceof HTMLInputElement)) return false
    clearCredential()
    report(undefined)
    issue('')
    field.value=parsed.address
    if(parsed.user)user.value=parsed.user
    if(parsed.port)port.value=String(parsed.port)
    showFilled(true)
    return true
  }
  function switchSource(next:boolean){
    if(manual===next||pending)return
    if(manual&&fields.current){
      // Keep only visible, non-secret connection fields while this dialog
      // is open. Passwords and native picker tokens never enter the draft.
      const values=new FormData(fields.current)
      saveDraft({name:String(values.get('name')??''),user:String(values.get('user')??''),
        address:String(values.get('address')??''),port:String(values.get('port')??'')})
    }
    issue('')
    showFilled(false)
    clearCredential()
    changeMode(next)
  }
  async function pickKey(){
    const request=++picker.current
    waiting(true)
    try{
      const result=await channel.call<{token:string;name:string}|null>('pickKey')
      if(!result||request!==picker.current)return
      if(secret.current)secret.current.value=''
      setFile(result)
    }catch{
      if(request===picker.current)issue('无法打开系统密钥选择窗口')
    }finally{
      if(request===picker.current)waiting(false)
    }
  }
  useLayoutEffect(()=>{
    if(!replaced&&!profileChanged)return
    if(replaced)select({alias:'',ref:undefined,invalid:true})
    if(manual&&!profileChanged)return
    cancelOpening()
    clearCredential()
    verified.current=null
    busy(false)
    accept(false)
    report(undefined)
    ask(null)
  },[replaced,manual,profileChanged])
  useEffect(()=>{
    if(!alias&&!selection.invalid&&!staleSource&&aliases.length){
      const first=firstUnused||aliases[0]
      select({alias:first,ref:refs.get(first),invalid:false})
    }
  },[alias,aliases,staleSource,selection.invalid,refs,firstUnused])
  useEffect(()=>{report(undefined);issue('')},[manual,alias,keyMode,file?.token])
  useLayoutEffect(()=>{
    if(!online&&switchTarget&&lastOnline.current===switchTarget)issue('这台主机已断开。请核对连接信息后重新连接。')
    lastOnline.current=online?switchTarget:undefined
  },[online,switchTarget])
  useLayoutEffect(()=>{
    if(pending)return
    if(!error?.field){
      if(error||tested)resultView.current?.scrollIntoView({block:'nearest'})
      return
    }
    // Scrolling the form to a trailing notice can hide the input that
    // just received focus. Keep the field and its inline hint together.
    const form=fields.current
    const input=form?.querySelector<HTMLElement>('[aria-invalid=true]')
    const viewport=form?.closest<HTMLElement>('.sv-dialog-body')
    if(!input||!viewport)return
    input.focus({preventScroll:true})
    revealWithin(viewport,input)
  },[pending,error,tested])
  useLayoutEffect(()=>channel.onIdentity(check=>{
    const proof=challenge.current
    if(!proof||proof.token!==current.current||check.token!==proof.token)return
    const invalid=!validPin(check.fingerprint)||!!proof.pin||proof.expected&&proof.expected!==check.fingerprint||
      check.name!==proof.name||typeof check.endpoint!=='string'||!check.endpoint||
      typeof check.keyType!=='string'||!check.keyType||proof.endpoint&&proof.endpoint!==check.endpoint
    if(invalid||channel.windowHidden||document.hidden){
      cancelOpening()
      busy(false)
      accept(false)
      ask(null)
      issue(invalid?'主机身份或指纹在核对期间发生变化，连接已停止。':'窗口已隐藏，指纹确认已取消。请重新连接并核对。')
      return
    }
    proof.pin=check.fingerprint
    proof.endpoint=check.endpoint
    challengeWindow.current=channel.windowGeneration
    ask(check)
  }),[channel])
  useLayoutEffect(()=>{
    const code=pinView.current
    if(!code||!current.current||fingerprint?.token!==current.current)return
    code.focus({preventScroll:true})
    code.scrollIntoView({block:'nearest'})
    // Separate the challenge from the initiating gesture even when a touch
    // screen or accessibility client reports two independent single taps.
    const token=current.current
    const invalidate=()=>{
      if(!channel.windowHidden&&!document.hidden&&channel.windowGeneration===challengeWindow.current)return
      if(current.current!==token||challengeWindow.current<0)return
      challengeWindow.current=-1
      cancelOpening()
      busy(false)
      armApproval('')
      ask(null)
      issue('窗口已隐藏，指纹确认已取消。请重新连接并核对。')
    }
    const detach=channel.onWindowState(invalidate)
    document.addEventListener('visibilitychange',invalidate)
    invalidate()
    const timer=window.setTimeout(()=>armApproval(token),500)
    return ()=>{
      window.clearTimeout(timer)
      detach()
      document.removeEventListener('visibilitychange',invalidate)
    }
  },[fingerprint?.token,fingerprint?.fingerprint])
  function cancelOpening(){
    const token=current.current
    current.current=''
    if(token)channel.cancelLogin(token)
  }
  function cancel(){
    if(saving.current)return
    picker.current++
    cancelOpening()
    if(secret.current)secret.current.value=''
    onClose()
  }
  async function submit(form:HTMLFormElement,mode:'connect'|'test'|SaveMode='connect'){
    if(current.current||choosing||saving.current||needsSelection||profileChanged||changedTarget)return
    if(online||atLimit&&mode!=='save'||bookFull&&(mode==='save'||mode==='saveConnect'))return
    const test=mode==='test'
    issue('');accept(false)
    const data=new FormData(form)
    const aliasRef=manual?undefined:selection.ref
    if(!manual&&(!aliases.includes(alias)||known?.alias===alias&&known.aliasRef&&known.aliasRef!==aliasRef)){
      issue('原 SSH 配置已变化，请刷新配置后重新选择主机。');return
    }
    const values={
      name:profile?.name??String(data.get('name')||defaultName),address:profile?.address??String(data.get('address')||''),
      user:profile?.user??String(data.get('user')||''),port:profile?String(profile.port):String(data.get('port')||''),keyMode,
    }
    const parsed=validateProfile(values,profile)
    if(manual){
      for(const field of ['name','address','port','user'] as const){
        if(!parsed.errors[field])continue
        issue(parsed.errors[field]!,pinnedForm?undefined:field)
        return
      }
    }
    const {candidate}=parsed
    const canonical=hostAddress(values.address)
    const name=manual?candidate.name:labels.get(alias)||alias
    const address=manual&&known&&!known.alias&&canonical===hostAddress(known.address)
      ?known.address.replace(/^\[|\]$/g,''):canonical
    const {user,port}=candidate
    const same=known && (manual ? canonical===hostAddress(known.address)&&user===known.user&&port===known.port :
      alias===known.alias&&(!known.aliasRef||aliasRef===known.aliasRef))
    if(!manual){
      const invalid=nameIssue(name,name===alias?63:40)
      if(invalid){issue('请选择有效的远程主机名称。');return}
    }
    const previous=same?known:manual?recentManual(peers,candidate):peers.find(h=>!h.connected&&matchesAlias(h,alias,refs))
    // Old or imported records can predate duplicate checks. Their displayed
    // numbers disambiguate them. Only a new manual identity reserves a name.
    if(manual&&!pinnedForm){
      const problem=nameConflict(name,{catalog:{aliases,labels,refs},saved,peers},{peerId:previous?.id})
      if(problem){issue(problem,'name');return}
    }
    if(mode==='save'||mode==='saveConnect'){
      if(!manual||pinnedForm||!onSaveOnly){issue('请刷新主机列表后重试。');return}
      if(mode==='save'){
        saving.current=true
        markSaving(true)
        try{await onSaveOnly(candidate)}
        catch(error){issue(error instanceof Error?error.message:'未保存主机，请重试。')}
        finally{saving.current=false;markSaving(false)}
        return
      }
    }
    if(manual&&keyMode&&!file){issue('请先选择本机 SSH 私钥。','privateKey');return}
    if(manual&&!keyMode&&!secret.current?.value){issue('请输入本次连接的密码。','password');return}
    const token=crypto.randomUUID()
    current.current=token
    ask(null)
    busy(true)
    testMode(test)
    remember(mode==='saveConnect')
    const peer=manual ? {name,address,user,port,...(keyMode?{keytoken:file?.token}:{})} : {name,alias,...(aliasRef?{ref:aliasRef}:{})}
    const target=manual?JSON.stringify(['host',canonical,user,port]):JSON.stringify(['alias',alias.toLowerCase(),aliasRef])
    // The test result UI is cleared on edits. The accepted server key must
    // still be checked on the same login, even after a label or key change.
    const pin=previous?.fingerprint||(verified.current?.target===target?verified.current.pin:'')
    // Keep the challenge scoped to this request across await, independent of
    // any later connection or a cancelled form reusing the same endpoint.
    const proof={token,pin:'',expected:pin,accepted:false,name,endpoint:manual?loginAddress(user,address,port):''}
    challenge.current=proof
    report(undefined)
    // A host can be reopened via its history row, connection manager or the new
    // connection form. An opt-out follows the same login in this window.
    const details=detailsAllowed(detailKey({address,user,port,alias:manual?undefined:alias}))&&previous?.details!==false
    const request=channel.call<Linked>('connect',{...peer,token,details,test,password:secret.current?.value||'',pin})
    if(secret.current)secret.current.value=''
    try{
      const result=await request
      const ownsId=typeof result?.id==='string'&&!!result.id&&result.id!=='local'&&!peers.some(h=>h.id===result.id)
      const release=()=>{if(ownsId)channel.releaseUnusedLogin(result.id,token)}
      if(token!==current.current){release();return}
      if(!validPin(result?.fingerprint)){
        release()
        throw new Error('未收到有效的主机指纹，请核对连接状态。')
      }
      if(pin&&result.fingerprint!==pin||proof.pin&&(!proof.accepted||proof.pin!==result.fingerprint)){
        release()
        throw new Error('收到的主机指纹与已确认的指纹不一致，请重新核对。')
      }
      if((!test&&(!ownsId||typeof result.connected!=='boolean'))||result.name!==name||!result.user||!result.address||
        !Number.isInteger(result.port)||result.port<1||result.port>65535||
        (proof.pin&&loginAddress(result.user,result.address,result.port)!==proof.endpoint)||
        manual&&(result.user!==user||hostAddress(result.address)!==canonical||result.port!==port)){
        release()
        throw new Error('返回的连接与所选主机不符，请核对账号、地址与端口。')
      }
      current.current=''
      if(test){
        release()
        busy(false);ask(null)
        verified.current={target,pin:result.fingerprint}
        report({pin:result.fingerprint})
        return
      }
      // The transport can end before its successful handshake reply arrives.
      // Preserve the verified target for an explicit retry, never start it.
      if(!result.connected)release()
      onConnected({...result,details:details&&result.details!==false,keyMode:manual&&keyMode,alias:manual?undefined:alias,aliasRef,profileId:manual&&same?known.profileId:undefined},mode==='saveConnect'?{...candidate,address}:undefined)
    }catch(err){
      if(token!==current.current)return
      current.current=''
      busy(false)
      report(undefined)
      ask(null)
      issue(err instanceof Error?err.message:'连接未完成。')
    }
  }
  const check=fingerprint&&fingerprint.token===current.current?fingerprint:null
  useLayoutEffect(()=>{
    if(needsSelection&&!pending&&!check){
      aliasPicker.current?.focus({preventScroll:true})
      aliasPicker.current?.scrollIntoView({block:'nearest'})
    }
  },[needsSelection,pending,check])
  const disabled=pending||choosing||needsSelection||persisting||profileChanged
  return <Modal className="desk-connect-dialog" title={check?'核对服务器指纹':known&&!known.id.startsWith('saved:')?'重新连接':'连接服务器'} width={490} onClose={cancel} footer={
    <>
      {!check&&!online&&!changedTarget&&!atLimit&&<button type="button" className="btn ghost sv-push" disabled={disabled}
        onClick={()=>{if(fields.current?.reportValidity())void submit(fields.current,'test')}}>{pending&&testing?'测试中…':'测试连接'}</button>}
      <button className="btn" onClick={cancel} disabled={persisting}>{pending?'取消连接':'取消'}</button>
      {manual&&!pinnedForm&&!disabled&&!check&&!bookFull&&onSaveOnly&&(atLimit?
        <button type="button" className="btn" onClick={()=>{if(fields.current?.reportValidity())void submit(fields.current,'save')}}>仅保存</button>:
        <SaveConnection onChoose={mode=>{if(fields.current?.reportValidity())void submit(fields.current,mode)}}/>)}
      {check ? <button type="button" key="accept" disabled={accepting||reviewed!==check.token} className="btn primary"
        onKeyDown={e=>{
          if((e.key==='Enter'||e.key===' ')&&(e.repeat||e.nativeEvent.isComposing||e.keyCode===229))e.preventDefault()
        }} onClick={e=>{
          e.preventDefault()
          // A fast reply can move this approval under the old connect
          // button. A second click in that gesture is not consent.
          if(e.detail>1||accepting||check.token!==current.current||reviewed!==check.token||
             channel.windowHidden||document.hidden||challengeWindow.current!==channel.windowGeneration)return
          const approval=challenge.current
          if(!approval||approval.token!==check.token||approval.pin!==check.fingerprint||approval.accepted)return
          approval.accepted=true
          challengeWindow.current=-1
          accept(true)
          void channel.call('trust',{token:current.current,trust:true}).catch(()=>{
            if(current.current!==check.token)return
            cancelOpening()
            ask(null)
            busy(false)
            accept(false)
            issue('主机校验未得到确认，请重新连接并核对。')
          })
        }}>{accepting?'正在连接…':saveAfterLogin?'信任并保存连接':'本次信任并连接'}</button>
        :changedTarget?<button type="button" key={'rename:'+alias} className="btn primary" disabled={disabled}
          onClick={()=>onRenameAlias(alias)}><Pencil size={15}/>重命名新主机</button>
        :online?<button key={'switch:'+online.id} className="btn primary" type="button" disabled={disabled}
          onClick={()=>onSwitch(online.id)}>切换到主机</button>
        :atLimit?<button key="manage" type="button" className="btn primary" disabled={persisting} onClick={onManage}>管理连接</button>
        :<button key="submit" className="btn primary" type="submit" form="sv-connect" disabled={disabled}>
        {persisting?'正在保存…':pending&&!testing?'正在连接…':'连接'}</button>}
    </>
  }>
    <form id="sv-connect" ref={fields} className="sv-form" autoComplete="off" onKeyDown={e=>{
      if(e.key==='Enter'&&(e.nativeEvent.isComposing||e.keyCode===229||e.repeat))e.preventDefault()
    }} onChange={e=>{
      const field=e.target as EventTarget
      issue('')
      if(field===secret.current)return
      if(field instanceof HTMLInputElement&&field.name==='name')return
      report(undefined)
      if(field instanceof HTMLInputElement&&['address','port','user'].includes(field.name)){
        showFilled(false)
        clearCredential()
      }
    }}
      onSubmit={e=>{e.preventDefault();void submit(e.currentTarget)}}>
      <fieldset disabled={pending||persisting} hidden={!!check} className="sv-form desk-form-fields">
        {!pinnedForm&&(!!aliases.length||staleSource||needsSelection) && <div role="group" aria-label="连接方式" className="sv-choice-row desk-source-tabs">{[[false,'SSH 配置'],[true,'手动输入']].map(([value,text])=>
          <button key={String(text)} type="button" className="btn" aria-pressed={manual===value}
            onClick={()=>switchSource(!!value)}>{text}</button>)}</div>}
        {!manual ? <>
          <label>本机 SSH 别名
            <select ref={aliasPicker} data-autofocus className="input"
              title={needsSelection||!alias?undefined:aliasOption(alias)} value={needsSelection?'':alias} onChange={e=>chooseAlias(e.target.value)}>
              {needsSelection&&<option value="" disabled>原 SSH 配置已变化，请重新选择</option>}
              {aliases.filter(a=>!staleSource||a!==known?.alias).map(a=><option key={a} value={a}>
                {aliasOption(a)}
              </option>)}
            </select>
          </label>
          {needsSelection&&<div role="alert" className="sv-issue"><CircleAlert size={16}/>原别名已删除或指向其他主机。请重新选择连接，或手动核对原地址和账号。</div>}
        </>:<>
          {pinnedForm&&known?<div className="desk-login-profile">
            <Server size={19}/>
            <div><strong><bdi>{profileLabel??hostLabel(known)}</bdi></strong><code dir="ltr">{endpoint(known)}</code></div>
            {profile&&onEdit&&!profileChanged&&<IconButton className="sm" label="编辑配置" onClick={()=>onEdit(profile)}><Pencil size={16}/></IconButton>}
          </div>:<>
          <div className="sv-form-row">
            <label>
              <span className="desk-address-caption">主机地址<small aria-hidden="true">可粘贴完整地址</small></span>
              <input {...invalid('address')} name="address" data-autofocus className="input" defaultValue={draft.address} autoCapitalize="none"
                spellCheck={false} placeholder="主机名或 IP" title="可粘贴 用户名@主机:端口"
                onPaste={e=>{
                  const field=e.currentTarget
                  const text=e.clipboardData.getData('text/plain')
                  if(/[\r\n]/.test(text)){e.preventDefault();issue('请只粘贴一行主机地址。','address');return}
                  if(field.value&&(field.selectionStart!==0||field.selectionEnd!==field.value.length))return
                  if(fillEndpoint(field,text))e.preventDefault()
                }}
                onBlur={e=>fillEndpoint(e.currentTarget,e.currentTarget.value)}/>
            </label>
            <label>端口<input {...invalid('port')} name="port" className="input" type="number" min="1" max="65535" defaultValue={draft.port}
              onInvalid={e=>{e.preventDefault();issue('请输入 1–65535 之间的整数。','port')}}/></label>
            {feedback('address','port')}
          </div>
          <div className="desk-name-user">
            <label>用户名<input {...invalid('user')} name="user" className="input" defaultValue={draft.user} autoCapitalize="none" placeholder="登录账号" spellCheck={false}/></label>
            <label>连接名称（可选）<input {...invalid('name')} name="name" className="input" defaultValue={draft.name} maxLength={80} placeholder={defaultName} /></label>
            {feedback('user','name')}
          </div>
          {filled&&<small className="desk-login-hint" role="status">已拆分登录地址，请核对用户名和端口。</small>}
          {bookFull&&<small className="desk-login-hint" role="status">已保存 {MAX_SAVED} 台主机。仍可直接连接，新增资料前请先在连接管理中移除不用的配置。</small>}
          </>}
          {profileChanged&&<p role="alert" className="sv-issue">主机资料已变化，请返回连接管理重新选择。</p>}
          <div className="desk-auth" role="group" aria-label="认证方式">
            <span>认证方式</span>
            <div className="sv-choice-row desk-source-tabs">
              <button type="button" className="btn" aria-pressed={!keyMode} onClick={()=>{if(keyMode){clearCredential();setKeyMode(false)}}}><LockKeyhole size={15}/>密码</button>
              <button type="button" className="btn" aria-pressed={keyMode} onClick={()=>{if(!keyMode){clearCredential();setKeyMode(true)}}}><KeyRound size={15}/>密钥</button>
            </div>
          </div>
          {keyMode && !atLimit && <button className="btn desk-key-choice" type="button" {...invalid('privateKey')} disabled={choosing} onClick={pickKey}
            title={file?.name}><KeyRound size={15}/>
            {choosing?'正在选择私钥…':file?.name?<FileName name={file.name}/>:'选择本机私钥'}
          </button>}
          {feedback('privateKey')}
        </>}
        {changedTarget?<div role="alert" className="sv-issue"><CircleAlert size={16}/>
          <span>此 SSH 别名的目标已改变。{hostLabel(changedTarget)} 仍在线，请先为新主机改名，避免混淆。改名只在 Serverview 中生效。</span>
        </div>:atLimit?<div className="sv-issue" role="status"><CircleAlert size={16}/>
          <span>已有 {MAX_ONLINE} 台服务器在线。要连接新主机，请先断开一台空闲的服务器。暂停刷新会保留连接。</span>
        </div>:online?<div className="desk-current-login" role="status">
          <CircleCheck size={17}/><span>此主机已连接，切换后可继续使用已有会话。</span>
        </div>:<label>{!manual||keyMode?'密钥口令（可选）':'连接密码'}<input {...invalid('password')} type="password" className="input" autoComplete="new-password" ref={secret} disabled={needsSelection||profileChanged}
          data-autofocus={pinnedForm||undefined} placeholder="仅本次使用，不保存"/></label>}
        {feedback('password')}
      </fieldset>
      {check&&<div className="sv-probe desk-fingerprint" role="alert">
        <Fingerprint size={20}/><div><b>{manual?profileLabel??check.name:aliasLabel(alias)}</b>
          <div>{check.endpoint} · {check.keyType}</div><code ref={pinView} tabIndex={0} dir="ltr">{check.fingerprint}</code>
          <p>请通过可信渠道核对指纹。{saveAfterLogin?'连接成功后，Serverview 会在本机加密保存主机资料和指纹。':'仅本次信任，不会改写 known_hosts。'}</p></div>
      </div>}
      {(error&&!error.field||tested&&!pending&&!check)&&<div ref={resultView}>
      {error&&!error.field&&<p className="sv-issue" role="alert"><CircleAlert size={16}/>{error.message}</p>}
      {tested&&!pending&&!check&&<div className="sv-probe desk-fingerprint good" role="status">
        <CircleCheck size={19}/><div><b>连接测试通过，已断开</b><code tabIndex={0} dir="ltr">{tested.pin}</code>
          <p>再次连接时将复核指纹。密码与密钥口令需要重新输入。</p></div>
      </div>}
      </div>}
    </form>
  </Modal>
}

type ProfileActions={hosts:HostProfile[];refs:ReadonlyMap<string,string>;edit:(h?:HostProfile,source?:Linked,alias?:string)=>void;reload:()=>void;error:string}
export function Connections({peers,aliases,labels,aliasError,rename,numbers,duplicates,refresh,book,resume,onDisconnect,onSelect,onClose,onConnect}:{
  numbers:HostNumbers
  duplicates:ReadonlySet<string>
  labels:ReadonlyMap<string,string>
  aliasError?:string
  rename:(target:RenameTarget,position:HostListPosition)=>void
  resume?:HostListPosition
  refresh:RefreshState
  book?:ProfileActions
  peers:Linked[];aliases:string[];onDisconnect:(peer:Peer)=>void;onSelect:(id:string)=>void;onClose:()=>void;onConnect:(h?:Linked,alias?:string)=>void
}){
  const [search,setSearch]=useState(resume?.search??'')
  const [detail,reveal]=useState('')
  const results=useRef<HTMLDivElement>(null)
  useVisibleFocus(results)
  useLayoutEffect(()=>{
    const list=results.current
    if(!list||!resume)return
    list.scrollTop=resume.top
    const row=Array.from(list.querySelectorAll<HTMLElement>('[data-host-row]')).find(item=>item.dataset.hostRow===resume.row)
    const button=row?.querySelectorAll<HTMLButtonElement>('button')[resume.control]??row?.querySelector('button')
    button?.focus({preventScroll:true})
    button?.scrollIntoView({block:'nearest'})
  },[resume])
  useLayoutEffect(()=>{
    if(!detail)return
    const code=results.current?.querySelector<HTMLElement>('.desk-key-detail code')
    if(!code)return
    code.focus({preventScroll:true})
    code.scrollIntoView({block:'nearest',inline:'nearest'})
  },[detail])
  const query=nameKey(search)
  const terms=query.split(' ')
  const rows:{rank:number;rawMatch:boolean;row:ReactElement}[]=[]
  function add(names:string[],description:string,row:()=>ReactElement){
    const text=nameKey([...names,description].join(' '))
    if(!terms.every(word=>text.includes(word)))return
    const rawMatch=!!query&&names.slice(1).some(n=>nameKey(n)===query)
    const rank=query&&nameKey(names[0])===query?2:rawMatch?1:0
    rows.push({rank,rawMatch,row:row()})
  }
  const searchEndpoint=(h:Peer)=>endpoint(h)+(h.port===22?':22':'')
  function focusResult(direction:number,source?:EventTarget){
    const list=results.current
    if(!list)return
    const buttons=Array.from(list.querySelectorAll<HTMLButtonElement>('.sv-host-result > button:first-child'))
    const row=source instanceof Element?source.closest('.sv-host-result'):null
    const index=row?buttons.findIndex(button=>row.contains(button)):-1
    if(index<0&&source)return
    if(index===0&&direction===-1)list.parentElement?.querySelector<HTMLInputElement>('input[type="search"]')?.focus()
    else {
      const next=buttons[Math.min(buttons.length-1,index+direction)]
      if(!next)return
      next.focus({preventScroll:true})
      revealWithin(list,next)
    }
  }
  const identify=(h:Peer)=>h.fingerprint&&<IconButton className="sm desk-pin"
    label={(detail===h.id?'收起':'查看')+'指纹 · '+h.name} aria-expanded={detail===h.id}
    onClick={()=>reveal(detail===h.id?'':h.id)}><ShieldCheck size={16}/></IconButton>
  const identity=(h:Peer)=>h.fingerprint&&detail===h.id&&<div className="desk-key-detail">
    <Fingerprint size={16}/><code dir="ltr" tabIndex={0}>{h.fingerprint}</code>
  </div>
  function peerTarget(h:Linked):RenameTarget{
    if(h.alias)return {kind:'ssh',alias:h.alias,name:h.name,peer:h}
    const profile=book?.hosts.find(s=>s.id===h.profileId)
    return profile?{kind:'saved',name:profile.name,profile,peer:h}:{kind:'session',name:h.name,peer:h}
  }
  function beginRename(target:RenameTarget){
    const active=document.activeElement
    const row=active?.closest<HTMLElement>('[data-host-row]')
    const index=row?Array.from(row.querySelectorAll('button')).findIndex(btn=>btn===active):0
    rename(target,{search,top:results.current?.scrollTop||0,row:row?.dataset.hostRow||'',control:Math.max(0,index)})
  }
  function renameButton(target:RenameTarget,label:string){
    return <IconButton className="sm" label={'重命名 · '+label} title="重命名"
      onClick={()=>beginRename(target)}><Pencil size={15}/></IconButton>
  }
  const peerRow=(h:Linked)=><div className="sv-host-result" key={h.id} data-host-row={'peer:'+h.id}>
        <button title="查看此连接" onClick={()=>onSelect(h.id)}><Server size={17}/><span><strong title={hostLabel(h)}>{hostLabel(h)}</strong><small title={endpoint(h)}>{h.nextProfileId?'原连接 · ':h.previousAlias?'原配置已变 · ':''}{endpoint(h)}</small></span>
          <span className={'sv-connect-state '+(!h.connected?'offline':isRefreshing(refresh,h.id)?'online':'standby')}>
            {!h.connected?'已断开':refresh.multi&&refreshBusy(refresh,h.id)?refresh.uncertain?'待确认':'调整中':
              isRefreshing(refresh,h.id)?'刷新中':refresh.multi?'已暂停':'已连接'}
          </span></button>
        {identify(h)}
        {h.alias&&!h.nextProfileId&&renameButton(peerTarget(h),hostLabel(h))}
        {book&&!book.error&&h.alias&&!h.nextProfileId&&!h.previousAlias&&book.refs.get(h.alias)&&
          <IconButton label={'编辑配置 · '+hostLabel(h)} className="sm" title="编辑主机" onClick={()=>book.edit(undefined,h,h.alias)}><Settings2 size={15}/></IconButton>}
        {/* A moved profile has its own editable row. Never put an editor
            for the new endpoint next to the old endpoint's identity. */}
        {book&&!book.error&&!h.alias&&!h.nextProfileId&&(()=>{
          const saved=book.hosts.find(s=>s.id===h.profileId)
          if(saved)return <IconButton label={'编辑配置 · '+saved.name} className="sm" onClick={()=>book.edit(saved,h)}><Pencil size={15}/></IconButton>
          return <IconButton label={'保存主机 · '+h.name} className="sm" onClick={()=>book.edit(undefined,h)}><Save size={15}/></IconButton>
        })()}
        {h.connected?<button className="btn sm" onClick={()=>onDisconnect(h)}><Unplug size={14}/>断开</button>:
          <button className="btn sm" title={h.nextProfileId?'打开新配置，核对后再连接':undefined} onClick={()=>onConnect(h)}>重连</button>}
        {identity(h)}
      </div>
  const addPeer=(h:Linked)=>add([hostLabel(h),h.name,h.alias||''],searchEndpoint(h),()=>peerRow(h))
  add(['本机','windows','local'],'',()=><div className="sv-host-result" key="local">
    <button title="切换到本机" onClick={()=>onSelect('local')}><Monitor size={17}/><span><strong>本机</strong><small>Windows</small></span></button>
  </div>)
  peers.filter(h=>h.connected).forEach(addPeer)
  book?.hosts.filter(s=>!peers.some(h=>h.profileId===s.id&&endpoint(h)===endpoint(savedLink(s)))).forEach(h=>{
    const link=savedLink(h)
    const label=catalogLabel(h.name,savedNumber(numbers,h.id),duplicates,h.address)
    add([label,h.name],searchEndpoint(link),()=><div className="sv-host-result" key={'saved:'+h.id} data-host-row={'saved:'+h.id}>
      <button type="button" onClick={()=>onConnect(link)}><Server size={17}/><span><strong title={label}>{label}</strong>
        <small title={endpoint(link)}>{endpoint(link)}</small></span>连接</button>
      {identify(link)}
      <IconButton label={'编辑配置 · '+h.name} className="sm" onClick={()=>book.edit(h)}><Pencil size={15}/></IconButton>
      {identity(link)}
    </div>)
  })
  aliases.forEach(a=>{
    const name=labels.get(a)||a
    const target:RenameTarget={kind:'ssh',alias:a,name}
    const label=catalogLabel(name,aliasNumber(numbers,a),duplicates)
    add([label,a,name],'',()=><div className="sv-host-result" key={'profile:'+a} data-host-row={'alias:'+a}>
      <button onClick={()=>onConnect(undefined,a)}><Server size={17}/><span><strong title={label}>{label}</strong>
        <small title={a}>本机 SSH 配置{label!==a?' · '+a:''}</small></span>连接</button>
      {renameButton(target,label)}
      {book&&!book.error&&book.refs.get(a)&&<IconButton label={'编辑配置 · '+label} title="编辑主机" className="sm"
        onClick={()=>book.edit(undefined,undefined,a)}><Settings2 size={15}/></IconButton>}
    </div>)
  })
  peers.filter(h=>!h.connected).forEach(addPeer)
  // Enter and arrow navigation follow the visible order. A label match
  // wins over a substring in another host's address or a longer name.
  rows.sort((a,b)=>b.rank-a.rank)
  return <Modal title="连接管理" className="desk-connections" onClose={onClose} width={548} footer={<>
    {book&&!book.error&&<span className="sv-small-note sv-push">手动输入时可选择保存主机</span>}
    <button type="button" className="btn primary" onClick={()=>onConnect()}><Plus size={15}/>新建连接</button>
  </>}>
    <label className="input sv-field-search"><Search size={16}/><input data-autofocus type="search" value={search} onChange={e=>{
      setSearch(e.target.value);reveal('')
      if(results.current)results.current.scrollTop=0
    }} placeholder="搜索主机、地址、用户" onKeyDown={e=>{
      if(e.nativeEvent.isComposing||e.keyCode===229)return
      if(e.key==='ArrowDown'){e.preventDefault();focusResult(1)}
      if(e.key==='Enter'){
        e.preventDefault()
        if(e.repeat)return
        // Prefer a unique visible number. A duplicate underlying name or
        // multiple partial results still need an explicit choice.
        if(rows.length>1&&(rows[0].rank===rows[1].rank||rows[0].rawMatch&&rows[1].rawMatch))focusResult(1)
        else results.current?.querySelector<HTMLButtonElement>('.sv-host-result > button:first-child')?.click()
      }
    }}/></label>
    <div className="sv-host-results" ref={results} onKeyDown={e=>{
      if((e.key==='ArrowUp'||e.key==='ArrowDown')&&!e.nativeEvent.isComposing){
        e.preventDefault()
        focusResult(e.key==='ArrowUp'?-1:1,e.target)
      }
    }}>
      {book?.error&&<div className="sv-issue" role="alert"><span>{book.error}</span><button type="button" className="btn sm" onClick={book.reload}>重试</button></div>}
      {aliasError&&<div className="sv-issue" role="alert"><span>{aliasError}</span></div>}
      {!rows.length&&<div className="sv-blank">未找到匹配连接</div>}
      {rows.map(({row})=>row)}
      {book&&!book.error&&<button type="button" className="btn ghost sm desk-book-refresh" onClick={book.reload}><RefreshCw size={14}/>刷新配置</button>}
    </div>
  </Modal>
}
