import { useId, useLayoutEffect, useRef, useState } from 'react'
import { CircleAlert, LoaderCircle, RotateCcw, Server } from 'lucide-react'
import { Modal } from '../ui'
import type { RenameProps } from './renameTypes'
import { nameIssue } from './hostNames'
import './renameHost.css'

export function RenameHost({target,save,onClose}:RenameProps){
  const ssh=target.kind==='ssh'
  const original=ssh?target.alias:target.name
  const [draft,setDraft]=useState(target.name)
  const [failure,setFailure]=useState('')
  const [busy,setBusy]=useState(false)
  const pending=useRef(false)
  const field=useRef<HTMLInputElement>(null)
  const error=useRef<HTMLDivElement>(null)
  const form=useRef<HTMLFormElement>(null)
  const submit=useRef<HTMLButtonElement>(null)
  const id=useId()
  const name=draft.trim()
  // Restoring the original alias must work even for a 63-character SSH Host.
  const limit=ssh&&name===original&&name.length>40?63:40
  const invalidName=nameIssue(draft,limit)
  const ready=name!==target.name&&!invalidName
  const scope=ssh?'SSH 别名':target.kind==='saved'?'已保存的主机':'临时主机'

  useLayoutEffect(()=>{
    field.current?.select()
    const node=form.current
    const view=node?.parentElement
    if(!view||!node)return
    const observer=new ResizeObserver(()=>{
      const focused=document.activeElement
      if(!focused||!node.contains(focused))return
      focused.scrollIntoView({block:'nearest'})
    })
    observer.observe(view)
    observer.observe(node)
    return ()=>{
      observer.disconnect()
      // A resize while the dialog was open can hide its sidebar opener.
      requestAnimationFrame(()=>{
        if(document.activeElement===document.body&&!document.querySelector('dialog[open]'))
          document.querySelector<HTMLButtonElement>('.desk .sv-current-host')?.focus({preventScroll:true})
      })
    }
  },[])
  useLayoutEffect(()=>{
    if(!failure)return
    error.current?.focus({preventScroll:true})
    error.current?.scrollIntoView({block:'nearest'})
  },[failure])

  function close(){if(!pending.current)onClose()}
  function reset(){
    if(pending.current)return
    setDraft(original)
    setFailure('')
    field.current?.focus()
    requestAnimationFrame(()=>field.current?.select())
  }
  async function commit(){
    if(pending.current||!ready)return
    pending.current=true
    setFailure('')
    setBusy(true)
    submit.current?.focus({preventScroll:true})
    try{
      await save(name)
    }catch(err){
      setFailure(err instanceof Error&&err.message?err.message.slice(0,320):'未能保存名称，请重试。')
    }finally{
      pending.current=false
      setBusy(false)
    }
  }
  return <Modal title="重命名主机" className={'rn-dialog'+(busy?' is-busy':'')} width={460} onClose={close}
    footer={<>
      <button className="btn" type="button" disabled={busy} onClick={close}>取消</button>
      <button ref={submit} className="btn primary" form={id} type="submit"
        disabled={!ready} aria-disabled={busy||!ready} aria-busy={busy}>
        {busy?<><LoaderCircle size={15} className="sv-spin"/>正在保存</>:'保存名称'}
      </button>
    </>}>
    <form id={id} ref={form} noValidate autoComplete="off" aria-busy={busy}
      onKeyDown={e=>{
        if(e.key==='Enter'&&(e.nativeEvent.isComposing||e.keyCode===229))
          e.preventDefault()
      }}
      onSubmit={e=>{
        e.preventDefault()
        void commit()
      }}>
      <fieldset className="rn-fields" disabled={busy}>
        <div className="rn-origin">
          <Server size={15}/><span>{scope}</span><bdi title={original}>{original}</bdi>
        </div>
        <div className="rn-field">
          <div className="rn-label">
            <label htmlFor={id+'-name'}>显示名称</label>
            <button className="rn-reset" type="button" onClick={reset} disabled={draft===original}>
              <RotateCcw size={13}/>{ssh?'恢复默认名':'恢复原名'}
            </button>
          </div>
          <div className="rn-name">
            <input ref={field} id={id+'-name'} className="input" type="text" name="name" data-autofocus
              value={draft} placeholder="例如 训练服务器" autoComplete="off" spellCheck={false} maxLength={256}
              aria-invalid={!!invalidName} aria-describedby={invalidName?id+'-issue':id+'-length'}
              onChange={event=>{
                setDraft(event.currentTarget.value)
                setFailure('')
              }}/>
            <span id={id+'-length'}>{[...name].length} / {limit}</span>
          </div>
          {invalidName&&<small className="rn-invalid" id={id+'-issue'}>{invalidName}</small>}
        </div>
        <p>{ssh?'仅更改 Serverview 中的显示名称，SSH 配置保持不变。':
          target.kind==='saved'?'保存到 Serverview 主机列表，连接信息和已有会话保持不变。':
          target.peer.previousAlias?'原 SSH 配置已变化。仅更改这个旧连接在当前窗口中的名称。':
          '名称仅在当前窗口生效，已有会话保持不变。'}</p>
      </fieldset>
      {failure&&<div role="alert" className="rn-error" ref={error} tabIndex={-1}>
        <CircleAlert size={15}/><span>{failure}</span>
      </div>}
    </form>
  </Modal>
}
