import { useEffect, useState } from 'react'
import { CircleAlert, LoaderCircle } from 'lucide-react'
import { Modal } from '../ui'
import type { DesktopChannel } from './channel'
import type { HostProfile } from './HostBook'
import type { Linked } from './Connect'
import { nameIssue } from './hostNames'

export type ProfileLookup = {alias:string;ref:string;name:string;source?:Linked}
type Endpoint = Pick<HostProfile,'address'|'port'|'user'>

/** An alias path and its private key stay native. Only an explicit edit
 * requests the non-secret endpoint, bound to the selected catalog revision. */
export function AliasProfile({request,api,onReady,onCancel}:{
  request:ProfileLookup
  api:DesktopChannel
  onReady:(request:ProfileLookup,value:HostProfile)=>void
  onCancel:()=>void
}){
  const [failed,fail]=useState(false)
  useEffect(()=>{
    let active=true
    const {alias,ref,name}=request
    void api.call<Endpoint>('profiles.describe',{alias,ref}).then(({address,user,port})=>{
      if(!active)return
      if(!address||typeof address!=='string'||!user||typeof user!=='string'||!Number.isInteger(port)||port<1||port>65535){
        fail(true)
        return
      }
      const short=[...name].slice(0,40).join('').trim()
      onReady(request,{id:'',name:nameIssue(short)?'':short,address,user,port,keyMode:true,sourceAlias:alias,sourceRef:ref})
    }).catch(()=>{if(active)fail(true)})
    return ()=>{active=false}
  },[api,request,onReady])
  return <Modal title="编辑主机" onClose={onCancel} width={424}
    footer={<button type="button" className="btn" onClick={onCancel}>{failed?'返回':'取消'}</button>}>
    {failed?<p className="hb-failure" role="alert"><CircleAlert size={16}/>无法读取该 SSH 别名。请在连接管理中刷新配置后重试。</p>:
      <div className="hb-pin" role="status"><LoaderCircle size={16} className="hb-spin"/>正在读取本机 SSH 配置…</div>}
  </Modal>
}
