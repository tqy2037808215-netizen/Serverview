import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ProcessActions, ProcessApproval, ProcessOutcome, ProcessRow } from '../live/types'
import { clockRolledBack, freshFor, sampleClock, type Feed } from '../live/feed'
import type { DesktopChannel } from './channel'

const token = /^[A-Za-z0-9_-]{16,128}$/
const expired = () => new Error('进程快照或连接已更新，请刷新后重新核对。')

// A confirmation is valid only in the same visible monitor, including its
// stream generation. The native host separately checks the process handle.
export function useProcessActions(api: DesktopChannel, host:string, hostLabel:string, account:string,
  feed:Feed|undefined, epoch:number, current:boolean, getFeed:(id:string)=>Feed|undefined): ProcessActions {
  const stream=feed?.id??0
  const timeline=feed?.timeline
  const stamp=feed?.received
  const processAt=feed?.frames.at(-1)?.raw?.processes?.at
  const windowGeneration=api.windowGeneration
  const [visibility,setVisibility]=useState(()=>({visible:!document.hidden,generation:0}))
  const guard=useRef<string|null>(null)
  const scope=JSON.stringify([host,stream,epoch,timeline,visibility.generation,windowGeneration])
  const canAct=current && visibility.visible && !api.unavailable && stream>0
  useEffect(()=>{
    const change=()=>{
      const visible=!document.hidden
      // React can batch hide and restore. A proof obtained before hiding
      // must still be revoked even if the final visibility is unchanged.
      if(!visible)guard.current=null
      setVisibility(prev=>({visible,generation:prev.generation+Number(!visible)}))
    }
    document.addEventListener('visibilitychange',change)
    return ()=>document.removeEventListener('visibilitychange',change)
  },[])
  useLayoutEffect(()=>{
    guard.current=canAct?scope:null
    return ()=>{guard.current=null}
  },[canAct,scope])
  return useMemo(()=>{
    const isCurrent=(beforeDispatch=true)=>{
      if(!canAct||document.hidden||api.unavailable||guard.current!==scope||api.windowGeneration!==windowGeneration)return false
      const latest=getFeed(host)
      if(!latest?.received||latest.id!==stream||latest.timeline!==timeline||latest.status!=='receiving'||latest.breakNext)return false
      // Between sample delivery and the next render, a visible row may no
      // longer represent the current snapshot. A slow preparation reply can
      // span normal utilization samples if the same process poll is current.
      if(beforeDispatch&&latest.received!==stamp || latest.frames.at(-1)?.raw?.processes?.at!==processAt)return false
      const now=sampleClock()
      return !clockRolledBack(latest.received,now)&&(freshFor(latest,now)??0)>0
    }
    const check=(row?:ProcessRow,beforeDispatch=true)=>{
      if(!isCurrent(beforeDispatch))throw expired()
      if(row&&(!Number.isSafeInteger(row.pid)||row.pid<2||!Number.isSafeInteger(row.gpu)||row.gpu<0||
        !row.identity||!token.test(row.identity)||!row.name||!row.user))throw expired()
    }
    const target=(row: ProcessRow)=>({host,stream,epoch,visibility:windowGeneration,identity:row.identity,pid:row.pid,gpu:row.gpu})
    return {
      hostLabel,account,scope,canAct,isCurrent,kind:host==='local'?'local':'ssh',
      async refresh(){
        check()
        await api.call('process.refresh',{host,stream,epoch,visibility:windowGeneration})
      },
      async prepare(row){
        check(row)
        const proof=await api.call<ProcessApproval>('process.prepare',target(row))
        check(row,false)
        if(!proof || !token.test(proof.token) || proof.pid!==row.pid || proof.gpu!==row.gpu ||
          proof.user!==row.user || proof.name!==row.name || !Array.isArray(proof.devices) ||
          !proof.devices.includes(row.gpu) || proof.devices.some(n=>!Number.isSafeInteger(n)||n<0||n>65535) ||
          new Set(proof.devices).size!==proof.devices.length ||
          !Number.isSafeInteger(proof.expiresInMs)||proof.expiresInMs<=0||proof.expiresInMs>20000)throw expired()
        return proof
      },
      async terminate(row,proof){
        check(row)
        if(!token.test(proof))throw expired()
        const result=await api.call<ProcessOutcome>('process.terminate',{...target(row),token:proof})
        return result && ['sent','gone','exited','uncertain'].includes(result.state) ? result : {state:'uncertain'}
      },
    } satisfies ProcessActions
  },[api,host,hostLabel,account,stream,epoch,timeline,stamp,processAt,getFeed,scope,canAct,windowGeneration])
}
