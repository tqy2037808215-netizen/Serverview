import { useEffect, useState } from 'react'
import { ChevronRight, LoaderCircle } from 'lucide-react'
import { Modal } from '../ui'
import type { DesktopChannel } from './channel'
import mark from '../mark.svg?inline'
import './about.css'

type Information = {guide:string; notices:{name:string;text:string}[]}

/** Content is supplied from the executable's resources, even if the SSH
 * component is unavailable. All documentation is rendered as plain text. */
export function About({api,version}:{api:DesktopChannel;version:string}){
  const [open,setOpen]=useState(false)
  const [info,setInfo]=useState<Information>()
  const [failed,setFailed]=useState(false)
  const [index,select]=useState(-1)
  useEffect(()=>{
    if(!open||info||failed)return
    let active=true
    void api.call<Information>('app.info').then(value=>{
      if(!active)return
      if(typeof value?.guide!=='string'||!value.guide.trim()||!Array.isArray(value.notices)||!value.notices.length||
          !value.notices.every(n=>typeof n?.name==='string'&&n.name.trim()&&typeof n.text==='string'&&n.text.trim()))
        throw new Error()
      setInfo(value)
    }).catch(()=>{if(active)setFailed(true)})
    return ()=>{active=false}
  },[open,api,info,failed])
  const showGuide=index===-1
  return <>
    <button className="sv-about-link" type="button" aria-label="关于与许可" aria-haspopup="dialog"
      onClick={()=>{select(-1);setFailed(false);setOpen(true)}}>
      <img src={mark} width={23} height={23} alt=""/>
      <strong>Serverview {version}</strong>
      <span>关于与许可</span><ChevronRight size={14}/>
    </button>
    {open&&<Modal className="sv-about" title="关于 Serverview" onClose={()=>setOpen(false)} width={610}
      footer={<button type="button" className="btn primary" onClick={()=>setOpen(false)}>返回设置</button>}>
      <div className="sv-about-head"><img src={mark} width={40} height={40} alt=""/>
        <div><strong>Serverview {version}</strong><span>GPU 训练工作台 · Windows x64</span></div>
      </div>
      {failed?<div className="sv-about-error"><span role="alert">未能读取程序内的说明文件。</span>
        <button className="btn sm" type="button" onClick={event=>{
          event.currentTarget.closest('dialog')?.querySelector<HTMLButtonElement>('.sv-dialog-head button')?.focus()
          setFailed(false)
        }}>重试</button></div>
        :!info?<div className="sv-about-error" role="status"><LoaderCircle className="sv-spin" size={15}/>正在读取说明…</div>:<>
          <div className="sv-choice-row">
            <button type="button" className="btn" aria-pressed={showGuide} onClick={()=>select(-1)}>使用指南</button>
            <button type="button" className="btn" aria-pressed={!showGuide} onClick={()=>select(i=>Math.max(i,0))}>软件许可</button>
          </div>
          {!showGuide&&<select className="input" value={index} aria-label="选择许可" onChange={e=>select(Number(e.currentTarget.value))}>
            {info.notices.map((item,i)=><option key={i} value={i}>{item.name}</option>)}
          </select>}
          <div key={index} className={'sv-about-text'+(showGuide?'':' notice')} tabIndex={0} role="region"
            aria-label={showGuide?'使用指南正文':info.notices[index].name}>
            {showGuide?info.guide.replace(/^Serverview[^\r\n]*\s+/,''):info.notices[index].text}
          </div>
        </>}
    </Modal>}
  </>
}
