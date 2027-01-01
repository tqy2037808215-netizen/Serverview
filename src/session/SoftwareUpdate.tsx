import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  ArrowUpCircle, CheckCircle2, CircleAlert, Download, ExternalLink, KeyRound, LoaderCircle,
  RefreshCw, RotateCw, ShieldCheck, Trash2, X,
} from 'lucide-react'
import { IconButton } from '../ui'
import mark from '../mark.svg?inline'
import type { SoftwareUpdates } from './updates'
import './update.css'

const size = (n:number) => n>=1048576 ? (n/1048576).toFixed(2)+' MiB'
  : n>=1024 ? (n/1024).toFixed(1)+' KiB' : n+' B'
const time = (stamp:number) => new Date(stamp).toLocaleString('zh-CN',{
  month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false,
})
const label = (version:string) => version ? ('v'+version.replace(/^v/i,'')) : ''

type Props = {
  active: boolean
  updates: SoftwareUpdates
  current: string
  blocked: string
  connected: boolean
  toggle: ReactNode
}

export function SoftwareUpdate({active,updates,current,blocked,connected,toggle}: Props) {
  const {state,sending,failure,restored} = useSyncExternalStore(updates.subscribe,updates.snapshot)
  const {phase,version,notes,bytes,total,checkedAt,needsAccess,access} = state
  const installing = phase==='installing'
  const downloading = phase==='downloading'
  const checking = phase==='checking'
  const working = checking || downloading || installing
  const busy = !!sending || working
  const ready = phase==='ready' || installing
  const available = phase==='available'
  const failed = phase==='error'
  const canRetry = failed && !!version && !needsAccess
  const cancel = () => void updates.request('cancel',state)
  const check = () => void updates.request('check',state)
  const authorize = () => void updates.request('access',state)
  const open = () => void updates.request('open',state)
  const title = restored ? '已恢复原版本' : checking ? '正在检查更新' : downloading ? (total>0&&bytes>=total ? '正在校验更新' : '正在下载 '+label(version))
    : installing ? '准备重启' : ready ? label(version)+' 已就绪' : available ? '发现新版本 '+label(version)
    : failed ? (canRetry ? '更新未完成' : '未能检查更新')
    : phase==='current' ? '已是最新版本' : 'Serverview'
  const Icon = working ? LoaderCircle : failed ? CircleAlert : ready ? ShieldCheck
    : available ? ArrowUpCircle : phase==='current' ? CheckCircle2 : RefreshCw
  const percent = total ? Math.floor(Math.min(100,bytes*100/total)) : 0
  const sub = [current&&'当前版本 '+label(current), !downloading&&version&&total ? size(total)
    : checkedAt ? '上次检查 '+time(checkedAt) : 'Windows x64'].filter(Boolean)
  const message = failure || state.message
  const caution = !ready || installing ? message : blocked ||
    [message,connected?'重启时会断开当前 SSH 连接。':''].filter(Boolean).join(' ') || '重启后将保留主机和设置。'
  const expanded = available || canRetry || downloading || ready
  // GitHub release notes are untrusted. Use bounded, plain text without
  // HTML, embedded links, images or directional overrides.
  const summary = expanded && notes.trim()
    ? notes.trim().slice(0,12_000).replace(/[\u202A-\u202E\u2066-\u2069]/g,'') : ''
  const status = useRef<HTMLDivElement>(null)
  const action = useRef<HTMLButtonElement|null>(null)
  useLayoutEffect(()=>{
    // A phase change can remove the button under keyboard focus. Never
    // transfer focus to a different action such as restart.
    if (active && action.current && (!action.current.isConnected || action.current.disabled) &&
        document.activeElement===document.body && status.current?.getClientRects().length) {
      status.current.focus({preventScroll:true})
    }
    action.current=null
  },[active,phase,sending])
  return <div className="up-page" data-phase={phase}
    onFocusCapture={event=>{ action.current=event.target instanceof HTMLButtonElement?event.target:null }}>
    <div className="up-heading">
      <div className="up-status" role="status" ref={status} tabIndex={-1}>
        {phase==='idle'?<img width={40} height={40} alt="" src={mark}/>
          :<span className="up-symbol" aria-hidden="true"><Icon size={21} className={working?'sv-spin':''}/></span>}
        <div><h3>{title}</h3><div className="up-meta">{sub.map(text=><span key={text}>{text}</span>)}</div></div>
      </div>
      {ready ?
        <button type="button" className="btn primary" data-update-install={active?'':undefined} key="install"
          aria-describedby={blocked?'update-blocked':undefined} disabled={!active||!!blocked||installing||!!sending}
          onClick={()=>void updates.request('install',state)}>
          <RotateCw size={15} />{installing?'准备重启…':'重启并更新'}</button>
        : downloading || checking ?
        <button type="button" className="btn" key="cancel" disabled={!!sending} onClick={cancel}>
          {sending==='cancel'?'正在取消…':checking?'取消检查':'取消下载'}</button>
        : needsAccess ?
        <button type="button" className="btn primary" key="access" disabled={busy} onClick={authorize}>
          <KeyRound size={15}/>{access?'管理授权':'设置授权'}</button>
        : available || canRetry ?
        <button type="button" className="btn primary" key="download" disabled={busy}
          onClick={()=>void updates.request('download',state)}>
          <Download size={15}/>{canRetry?'重新下载':'下载更新'}</button> :
        <button type="button" className="btn primary" key="check" disabled={busy} onClick={check}>
          <RefreshCw size={15}/>{failed?'重新检查':'检查更新'}</button>}
    </div>
    {downloading&&<div className="up-transfer">
      <progress aria-label="更新下载进度" max={total||1} value={total?Math.min(total,bytes):undefined}/>
      <div><span>{size(bytes)}{total?' / '+size(total):''}</span>{!!total&&<b>{percent}%</b>}</div>
    </div>}
    {caution&&<p role="status" id="update-blocked"
      className={'up-note'+(failure||failed||ready&&blocked?' issue':'')}>{caution}</p>}
    {needsAccess&&<p className="up-hint">使用 GitHub 细粒度令牌，只需授权此仓库的 Contents 读取权限。令牌由当前 Windows 账号加密保存。</p>}
    {summary&&<div className="up-notes">
      <h4>更新日志</h4>
      <div role="region" tabIndex={0} aria-label="更新日志" key={version} dir="auto">{summary}</div>
    </div>}
    {toggle}
    <div className="up-links">
      <button type="button" onClick={open} disabled={!!sending||installing} title="在浏览器中打开 GitHub 发行页，网页可能显示仓库所有者">
        <ExternalLink size={14}/>{sending==='open'?'打开中…':failed||ready?'手动下载':'查看发行版'}</button>
      {ready&&<button type="button" disabled={busy} title="仅清除本次下载，不影响当前版本和配置"
        onClick={()=>void updates.request('discard',state)}><Trash2 size={14}/>移除更新包</button>}
      {!needsAccess&&!ready&&<button type="button" disabled={busy} onClick={authorize}
        title="由 Windows 加密保存或清除私有仓库的访问令牌">
        <KeyRound size={14}/>{access?'管理授权':'私有仓库授权'}</button>}
      {(available||canRetry||needsAccess)&&!working&&<button type="button" disabled={busy} onClick={check}>
        <RefreshCw size={14}/>重新检查</button>}
    </div>
    {downloading&&<p className="up-hint">可关闭设置继续使用。完全退出后需要重新下载。</p>}
  </div>
}

type Notice = {
  updates: SoftwareUpdates
  visible: boolean
  open: () => void
}

// Only the toast and the active preferences panel observe download progress.
// No modal or keyboard focus change is initiated by an update event.
export function UpdateNotice({updates,visible,open}:Notice) {
  const {state,restored} = useSyncExternalStore(updates.subscribe,updates.snapshot)
  const {phase,version} = state
  const toast = useRef<HTMLDivElement>(null)
  const shown = useRef('')
  const [active, display] = useState('')
  const key = restored ? 'restored' : (phase==='available'||phase==='ready') && version ? phase+version : ''
  useEffect(()=>{
    if (!key || !visible || document.hidden || document.querySelector('dialog[open]')) {
      display('')
      if (document.querySelector('dialog[open] .ds-panel:not([hidden]) .up-page')) shown.current=key
      return
    }
    if (shown.current===key) return
    shown.current=key
    display(key)
    let timer=setTimeout(expire,10000)
    function expire(){
      if (toast.current?.matches(':hover, :focus-within')) timer=setTimeout(expire,1500)
      else display('')
    }
    return ()=>clearTimeout(timer)
  },[key,visible])
  if (!active||active!==key||!visible) return null
  return <div className="sv-toast up-toast" role="status" ref={toast}>
    {restored?<><CircleAlert size={17}/><span>更新失败，已恢复原版本</span></>
      :<><ArrowUpCircle size={17}/><span>{phase==='ready'?'更新已就绪':'发现新版本'} {label(version)}</span></>}
    <button type="button" className="btn sm ghost" onClick={open}>查看更新</button>
    <IconButton className="sm" label="关闭更新提示" onClick={()=>display('')}><X size={14}/></IconButton>
  </div>
}
