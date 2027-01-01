import {useRef,useState} from 'react'
import type {DesktopChannel} from './channel'
import type {Linked} from './Connect'
import type {HostProfile} from './HostBook'
import type {RenameTarget} from './renameTypes'
import { nameConflict } from './hostNames'

type Entry={alias:string;name:string;ref:string}
type Catalog={revision:string;entries:Entry[];error?:string}
export type AliasList=ReturnType<typeof parseCatalog>

function parseCatalog(input:Catalog){
  const {entries}=input
  if(!Array.isArray(entries)||entries.some(x=>!x||!x.alias||!x.name||!x.ref||[x.alias,x.name,x.ref].some(s=>typeof s!=='string'))||
    new Set(entries.map(x=>x.alias)).size!==entries.length)throw new Error('SSH 主机列表格式有误，请刷新配置。')
  return {revision:input.revision,error:input.error||'',entries,
    aliases:entries.map(x=>x.alias),labels:new Map(entries.map(x=>[x.alias,x.name])),
    refs:new Map(entries.map(x=>[x.alias,x.ref]))}
}

export function useAliasCatalog(api:DesktopChannel,adopt:(previous:AliasList,next:AliasList)=>void){
  const [catalog,set]=useState(()=>parseCatalog({entries:[],revision:''}))
  const current=useRef(catalog)
  const generation=useRef(0)
  const writing=useRef(false)
  function apply(next:AliasList){
    const prior=current.current
    current.current=next
    set(next)
    adopt(prior,next)
  }
  async function load(){
    if(writing.current||api.unavailable)return
    const id=++generation.current
    try{
      const value=await api.call<Catalog>('profiles')
      if(id!==generation.current||api.unavailable)return
      const next=parseCatalog(value)
      if(next.error && !next.entries.length && current.current.entries.length) {
        apply({...current.current,error:next.error,revision:''})
      }else apply(next)
    }catch{
      if(id===generation.current)apply({...current.current,revision:'',error:'本机 SSH 配置读取失败，请刷新配置。'})
    }
  }
  async function rename(alias:string,name:string,revision:string) {
    if(writing.current)throw new Error('正在保存主机名称，请稍候。')
    if(!revision||current.current.revision!==revision||current.current.error)
      throw new Error(current.current.error||'本机配置已变化，请在连接管理中刷新配置后重新选择。')
    const prior=current.current.refs.get(alias)
    if(!prior)throw new Error('此别名已失效，请在连接管理中刷新配置。')
    writing.current=true
    generation.current++
    try{
      const value=await api.call<Catalog>('profiles.rename',{alias,name,revision})
      const next=parseCatalog(value)
      if(!next.revision || next.error || next.labels.get(alias)!==name || next.refs.get(alias)!==prior)
        throw new Error('未能确认保存结果，请刷新配置核对。')
      apply(next)
    }finally{writing.current=false}
  }
  return {catalog,load,rename}
}

export function checkHostName(target:RenameTarget,name:string,catalog:AliasList,saved:HostProfile[],peers:Linked[]) {
  const issue=nameConflict(name,{catalog,saved,peers},{
    alias:target.kind==='ssh'?target.alias:target.kind==='saved'&&target.profile.sourceAlias&&
      catalog.refs.get(target.profile.sourceAlias)===target.profile.sourceRef?target.profile.sourceAlias:undefined,
    profileId:target.kind==='saved'?target.profile.id:undefined,
    peerId:target.peer?.id,
  })
  if(issue)throw new Error(issue)
}
