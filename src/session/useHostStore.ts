import { useRef, useState } from 'react'
import type { Linked } from './Connect'
import { profileFields, type HostProfile } from './HostBook'
import type { DesktopChannel } from './channel'
import { nameConflict, type NameRegistry } from './hostNames'

type Book = {revision:string;hosts:HostProfile[]}
type Source = Pick<Linked,'id'|'address'|'port'|'user'|'fingerprint'>
type EditRequest = {profile?:HostProfile;source?:Source;revision?:string;peerId?:string}
export function sameProfile(saved:HostProfile,h:Source){
  return saved.address===h.address&&saved.port===h.port&&saved.user===h.user&&
    (!saved.fingerprint||!h.fingerprint||saved.fingerprint===h.fingerprint)
}
function fromPeer(h:Linked):HostProfile{
  return {id:'',name:h.name,address:h.address,user:h.user,port:h.port,keyMode:!!h.keyMode,
    fingerprint:h.connected?h.fingerprint:undefined}
}
export function useHostStore(api:DesktopChannel,catalog:NameRegistry['catalog'],peers:Linked[]){
  const [available,setAvailable]=useState(false)
  const [book,replace]=useState<Book>({hosts:[],revision:''})
  const [error,showError]=useState('')
  const [target,edit]=useState<EditRequest>({})
  const seq=useRef(0)
  async function reload(){
    const id=++seq.current
    setAvailable(true)
    try{
      const next=await api.call<Book>('book.load')
      if(id!==seq.current)return
      if(!next||!Array.isArray(next.hosts)||!next.revision)throw new Error('主机列表格式有误，无法加载。')
      replace({revision:next.revision,hosts:next.hosts.map(profileFields)})
      showError('')
    }catch(err){
      if(id===seq.current)showError(err instanceof Error?err.message:'主机配置未能加载')
    }
  }
  function start(profile?:HostProfile,source?:Linked){
    const record=profile?profileFields(profile):(source?fromPeer(source):undefined)
    const live=source?.connected&&record&&sameProfile(record,source)?{
      id:source.id,address:source.address,user:source.user,port:source.port,fingerprint:source.fingerprint,
    }:undefined
    edit({revision:book.revision,profile:record&&live?{...record,fingerprint:record.fingerprint||live.fingerprint}:record,source:live,peerId:source?.id})
  }
  async function write(profile:HostProfile, remove:boolean, context:EditRequest, justConnected=false){
    // An alias can be reassigned externally after a record was saved.
    // Existing, disambiguated names remain valid for endpoint-only edits.
    if(!remove&&(!profile.id||!book.hosts.some(h=>h.id===profile.id&&h.name===profile.name))) {
      const linked=profile.sourceAlias&&profile.sourceRef&&catalog.refs.get(profile.sourceAlias)===profile.sourceRef?profile.sourceAlias:undefined
      if(!profile.id&&profile.sourceAlias&&!linked)throw new Error('SSH 配置已变化，请刷新后重新编辑。')
      const problem=nameConflict(profile.name,{catalog,saved:book.hosts,peers},{alias:linked,peerId:context.peerId,profileId:profile.id})
      if(problem)throw new Error(problem)
    }
    if(!context.revision||error||context.revision!==book.revision)throw new Error('配置已变更或尚未加载，返回后请刷新。')
    // Only the verified live connection can supply the pin to the native store.
    const source=!remove&&context.source&&sameProfile(profile,context.source)?context.source:undefined
    if(source&&!justConnected&&!peers.some(p=>p.connected&&p.id===source.id&&sameProfile(profile,p)&&p.fingerprint===source.fingerprint)){
      throw new Error('原连接已断开或身份已变化，请重新核对主机。')
    }
    const host=source?.id
    const next=await api.call<Book>(remove?'book.remove':'book.save',{profile:profileFields(profile),revision:context.revision,host})
    if(!next?.revision||!Array.isArray(next.hosts))throw new Error('未收到保存结果，请刷新主机列表重新核对。')
    seq.current++
    const clean=next.hosts.map(profileFields)
    replace({revision:next.revision,hosts:clean})
    const saved=clean.find(p=>p.name===profile.name&&(!profile.id||p.id===profile.id)&&sameProfile(p,profile))
    if(!remove&&(!saved?.id||source&&source.fingerprint!==saved.fingerprint))
      throw new Error('保存结果未能核对，请刷新主机列表。')
    if(saved&&(saved.sourceAlias!==profile.sourceAlias||saved.sourceRef!==profile.sourceRef))
      throw new Error('主机来源已变化，请刷新后重新核对。')
    return {host,sourceId:context.peerId,profile:saved}
  }
  function save(profile:HostProfile,remove:boolean){return write(profile,remove,target)}
  function create(profile:HostProfile,peer?:Linked,previous?:Linked){
    // A successful new connection is not in the previous render's peers.
    // The bridge independently checks the live id and obtains its own pin.
    if(profile.id||peer&&(!peer.connected||peer.alias||!peer.fingerprint||!sameProfile(profile,peer)))
      throw new Error('连接身份已变化，未保存主机。')
    const old=previous&&!previous.alias&&!previous.profileId&&!previous.connected&&sameProfile(profile,previous)?previous:undefined
    return write(profileFields(profile),false,{revision:book.revision,source:peer,peerId:old?.id??peer?.id},!!peer)
  }
  return {available,canSave:available&&!!book.revision&&!error,hosts:book.hosts,profile:target.profile,error,reload,start,save,create}
}
