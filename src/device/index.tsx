import { useEffect, useRef, useState } from 'react'
import { FileViewer } from '../viewer'
import type { FileViewerProps, ViewerFile } from '../viewer/types'
import type { ToastFn } from '../types'
import { canPick, canSaveAs, describeFile, pickDevice, safeMessage, saveCopy, saveDevice, type DeviceSession } from './files'

export function deviceActions(session:DeviceSession, apply:(action:()=>Promise<DeviceSession>)=>Promise<ViewerFile>):
  Pick<FileViewerProps,'onSave'|'onReload'|'onSaveAs'> {
  const save = (text:string,expected:ViewerFile) => apply(async()=>{
    if(!session.handle || expected.id!==session.file.id)throw new Error('文件选择已失效，请重新打开')
    return {handle:session.handle, file:await saveDevice(session.handle,expected,text)}
  })
  return {
    onReload:session.handle?()=>apply(async()=>({...session,file:await describeFile(await session.handle!.getFile(),session.file.id)})):undefined,
    onSave:session.handle?save:undefined,
    onSaveAs:canSaveAs()?(text,expected)=>apply(()=>saveCopy(session,text,expected)):undefined,
  }
}

/** No path or file content is persisted. Each tab retains one handle only
 * while the corresponding editor is open. All reads require a user picker.
 */
export function useDeviceViewer(active:boolean, toast: ToastFn, dirty:(flag:boolean)=>void) {
  const [session,setSession] = useState<DeviceSession|null>(null)
  const picker = useRef<HTMLInputElement>(null)
  const pending = useRef(false)
  const generation = useRef(0)
  const busy = useRef(false)
  useEffect(()=>{
    if(!active) { generation.current++;pending.current=false }
    return ()=>{generation.current++}
  },[active])
  async function request(action:(current:()=>boolean)=>Promise<DeviceSession|null>) {
    if(!active || pending.current || session)return
    pending.current=true
    const requestId=++generation.current
    try {
      const current=()=>requestId===generation.current&&!document.querySelector('dialog[open]')
      const next = await action(current)
      if (next && current()) setSession(next)
    } catch(error) {
      if (requestId===generation.current && !(error instanceof DOMException && error.name==='AbortError')) toast(safeMessage(error),'error')
    } finally {
      if (requestId===generation.current) pending.current=false
    }
  }
  function open(){
    if(session||pending.current||!active)return
    if(canPick())void request(pickDevice)
    else picker.current?.click()
  }
  async function apply(action:()=>Promise<DeviceSession>) {
    if(busy.current)throw new Error('正在处理此文件，请稍候')
    busy.current=true
    try {
      const updated=await action()
      setSession(updated)
      return updated.file
    } catch(error) {throw new Error(safeMessage(error))}
    finally {busy.current=false}
  }
  const element = <>
    <input type="file" ref={picker} hidden aria-label="选择一个本机文件" onChange={e=>{
      const file=e.target.files?.[0]
      e.target.value=''
      if(file)void request(async()=>({file:await describeFile(file,crypto.randomUUID())}))
    }} />
    {session&&<FileViewer
      file={session.file}
      onClose={()=>{if(!busy.current){setSession(null);dirty(false)}}}
      onDirtyChange={dirty}
      {...deviceActions(session,apply)}
    />}
  </>
  return {open,element}
}
