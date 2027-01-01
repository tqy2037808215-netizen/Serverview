import { useCallback, useLayoutEffect, useRef, useState, type RefCallback } from 'react'
import {
  Activity, ChevronRight, CircleAlert, CirclePause, Clock3, CloudOff,
  Info, LoaderCircle, Pause, Play, Radio, Unplug,
} from 'lucide-react'
import { labels, Readings } from '../live/Readings'
import type { Feed } from '../live/feed'
import type { ProcessActions } from '../live/types'
import { useReadingPosition, type Position } from '../monitor/position'
import { Modal } from '../ui'
import { useDesktopOptions } from './options'
import { useDelayed, type LocalSampling } from './useFeedHistory'
import './refresh.css'

type RefreshControls = {
  multi?: boolean
  running: boolean
  busy: boolean
  ownerName?: string
  primary: boolean
  onStart: () => void
  onPause: () => void
}

type Props = {
  processActions?: ProcessActions
  name: string
  identity: string
  extended: boolean
  changing: boolean
  change?: (active:boolean) => Promise<void>
  restart?: () => void
  restarting: boolean
  feed: Feed
  local: boolean
  localState?: LocalSampling
  enabled: boolean
  toggle: () => void
  active: boolean
  background?: boolean
  showDetails: boolean
  onDetails: (open:boolean) => void
  refresh?: RefreshControls
}

function timestamp(at?:number) {
  if (at === undefined) return null
  const date = new Date(at)
  if (!Number.isFinite(date.getTime())) return null
  const two = (value:number) => String(value).padStart(2,'0')
  const year = date.getFullYear()
  const day = two(date.getMonth() + 1) + '-' + two(date.getDate())
  const clock = date.toTimeString().slice(0,8)
  return {
    full: year + '-' + day + ' ' + clock,
    short: (year === new Date(Date.now()).getFullYear() ? '' : year + '-') + day + ' ' + clock,
    iso: date.toISOString(),
  }
}

function RefreshAction({control,focusRef}:{control:RefreshControls;focusRef?:RefCallback<HTMLButtonElement>}) {
  const {multi, running, busy, primary, ownerName, onPause, onStart} = control
  const promote = !multi && !primary
  const label = promote ? '设为刷新主机' : running ? '暂停刷新' : '开启刷新'
  const hint = multi ? (running ? '仅暂停这台服务器的刷新，保留当前读数' : '仅开启这台服务器的刷新')
    : promote ? ownerName ? '设为刷新主机后，「' + ownerName + '」将暂停刷新' : '仅刷新这台远程主机'
    : running ? '暂停自动采样，保留刷新主机和当前读数' : '恢复这台远程主机的自动刷新'
  return <button type="button" ref={focusRef} data-primary={multi ? undefined : primary}
    className={'btn desk-refresh-action' + (!promote && running ? '' : ' primary')}
    aria-label={label} title={busy ? '正在切换刷新状态' : hint} aria-disabled={busy} aria-busy={busy}
    onKeyDown={event => { if (event.repeat && (event.key === ' ' || event.key === 'Enter')) event.preventDefault() }}
    onClick={event => { if (!busy && event.detail < 2) (!promote && running ? onPause : onStart)() }}>
    {busy ? <LoaderCircle size={15} className="sv-spin"/> : promote ? <Activity size={15}/> : running ? <Pause size={14}/> : <Play size={14}/>}
    <span>{busy ? '切换中…' : label}</span>
  </button>
}

export function MonitorView({
  name,identity,feed,local,localState,enabled,toggle,active,background=false,showDetails,onDetails,
  restart,restarting,extended,changing,change,refresh,processActions,
}:Props) {
  const {options}=useDesktopOptions()
  const [detailError,setDetailError] = useState('')
  const position=useRef<Position>({top:0})
  const viewport=useReadingPosition(active&&feed.frames.length>0,undefined,position.current,true)
  const last = feed.frames.at(-1)?.raw?.at
  const stamp = timestamp(last)
  const disconnected = !!refresh && !enabled
  const ended = localState ? localState.action==='retry'||localState.action==='retryPause'
    : disconnected || !['waiting','receiving','starting','paused','idle'].includes(feed.status)
  const paused = localState ? localState.action==='resume' : !ended && !refresh?.running
  const busy = !ended && !!refresh?.busy
  const waiting = localState ? localState.phase==='waiting' : !ended && !paused && ['waiting','starting'].includes(feed.status)
  const receiving = !local && !ended && !paused && !waiting && !busy
  const delayed = useDelayed(receiving ? feed : undefined,(active||showDetails)&&!background)
  const stale = localState ? localState.phase==='stale' : receiving && delayed
  const complete = ended && ['finished','stopped'].includes(feed.status)
  const interrupted = stale || (ended && !complete && !localState?.busy)
  const promote = !!refresh && !refresh.multi && !refresh.primary && enabled
  const owner = refresh && !refresh.multi && !refresh.primary ? refresh.ownerName : undefined
  const standby = promote ? (stamp ? '快照' : '未刷新') : '已暂停'
  const state = localState ? localState.label : disconnected ? (complete ? '已断开' : labels.lost) : busy ? '正在切换刷新'
    : paused ? standby : stale ? '更新延迟'
    : feed.status==='timeout' ? '采样超时' : labels[feed.status] || '采样中断'
  const shortState = disconnected && !complete ? '连接已中断' : refresh && state.length>8 ? '采样异常' : state
  const summaryState = localState ? localState.phase==='running'?'实时':localState.label
    : busy ? '切换中…' : paused ? (promote?'快照':'已暂停') : waiting ? '等待首帧'
    : complete && !disconnected ? '已结束' : stale || ended ? shortState : '实时'
  const snapshot = !!stamp && (paused || waiting || busy || ended || stale)
  const showOwner = !busy && owner
  const details = useRef(onDetails)
  useLayoutEffect(() => { details.current = onDetails }, [onDetails])
  const open = useCallback(() => details.current(true), [])
  // The empty-state button, chart button and retry action replace each other.
  // Only carry focus across the replacement if it belonged to that control.
  const carryFocus = useRef(false)
  const focusRef = useCallback((node:HTMLButtonElement|null) => {
    if (!node) return
    if (carryFocus.current && document.activeElement === document.body &&
        node.getClientRects().length && !document.querySelector('dialog[open]')) {
      node.focus({preventScroll:true})
    }
    carryFocus.current = false
    return () => { carryFocus.current = document.activeElement === node }
  }, [])

  const summary = <button type="button" className={'desk-sample-state ' + (interrupted ? 'mon-state-warn' : 'mon-live') + (snapshot ? ' quiet' : '')}
    onClick={open} aria-label="采集状态"
    title={state + (stamp ? ' · 最后更新 ' + stamp.full : '') + (showOwner ? ' · 刷新主机 ' + owner : '') + ' · 查看采集详情'}>
    {interrupted ? <CircleAlert size={14}/> : snapshot ? <Clock3 size={14}/> : <i/>}
    {summaryState}
    {snapshot ? <time dateTime={stamp.iso} title={stamp.full}>{refresh&&<bdi className="desk-sample-day">{stamp.short.slice(0,-8)}</bdi>}{stamp.full.slice(-8)}</time>
      : <><span className="desk-live-period"> · 每 {feed.period/1000} 秒刷新</span>
        {stamp&&<span className="desk-live-at" title={'最新样本 '+stamp.full}>{stamp.full.slice(-8)}</span>}</>}
    {showOwner && <span className="desk-refresh-owner"><Activity size={13}/>刷新主机 <bdi>{owner}</bdi></span>}
    <ChevronRight size={12}/>
  </button>
  const action = refresh && !ended ? <RefreshAction control={refresh} focusRef={focusRef}/>
    : local && paused ? <button type="button" className="btn primary desk-refresh-action" ref={focusRef} onClick={toggle}><Play size={14}/>恢复采样</button> : undefined
  const cold = paused && !busy
  const retry = localState?.actionLabel ?? (promote ? '设为刷新主机' : restarting ? '正在启动…' : disconnected ? '重新连接' : '重新采样')
  const recovery = !local ? enabled ? 'SSH 会话仍在，监控采样已停止。' : (complete ? '连接已结束' : labels.lost) + '，重连需再次确认。'
    : localState?.busy ? '正在重新启动本机采集。' : localState?.phase==='waitingTimeout' ? '尚未收到本机的新样本。'
    : localState?.phase==='unconfirmed' ? '本机'+localState.label+'。' : '本机采集已停止。'

  return <div ref={viewport} className="mon-scroll" hidden={!active} data-local-sampling={localState?.phase} data-refresh={refresh
    ? ended ? 'ended' : busy ? 'busy' : paused ? 'snapshot' : waiting ? 'starting' : 'running'
    : undefined}>
    <div className="mon-layout">
      {feed.frames.length ? <Readings key={feed.viewId ?? feed.id} feed={feed} identity={identity} initialRange={options.initialRange}
        processActions={processActions}
        withProcesses={extended} ended={ended || paused || stale || busy || waiting} active={active}
        summary={summary} refreshAction={action} info={open}/>
      : <section className={'lv-empty panel' + (refresh ? ' desk-refresh-empty' : '')}>
          {ended && !localState?.busy ? <CloudOff size={29}/> : cold ? <CirclePause size={27}/> : <LoaderCircle size={26} className="sv-spin"/>}
          <h2>{cold ? local ? '本机采样已暂停' : promote ? '已连接，尚未刷新' : '已暂停刷新' : busy ? '正在启动监控' : state}</h2>
          <p>{promote && !busy
            ? owner ? <>设为刷新主机后，原主机「<bdi className="desk-refresh-owner">{owner}</bdi>」将暂停刷新。</>
            : '设为刷新主机后即可查看资源用量与趋势。'
            : ended ? '没有可用的历史读数。'
            : cold ? local ? '恢复采样后即可查看本机读数。' : '开启刷新后即可查看这台远程主机的资源用量与趋势。'
            : '首次速率需要两个样本。'}</p>
          <div className="desk-empty-actions">
            {action}
            <button type="button" className="btn" onClick={open}><Info size={15}/>采集详情</button>
          </div>
        </section>}
      {ended && restart && <div className="desk-resume">
        <span>{localState?.busy?<LoaderCircle size={15} className="sv-spin"/>:<CircleAlert size={15}/>}{recovery}</span>
        <button type="button" className="btn sm" ref={focusRef} disabled={restarting || !!refresh?.busy} onClick={restart}>{retry}</button>
      </div>}
      {showDetails && <Modal title="采集详情" className="desk-collection-dialog" width={454} onClose={()=>onDetails(false)} footer={<>
        {ended && restart && <button type="button" className="btn sm" disabled={restarting || !!refresh?.busy} onClick={()=>{onDetails(false);restart()}}>{retry}</button>}
        {(!ended || !local && enabled || localState?.phase==='waitingTimeout') && <button type="button" className={'btn sm ' + (local ? 'desk-local-toggle' : 'lv-stop')}
          onClick={()=>{onDetails(false);toggle()}}>
          {local ? <Radio size={14}/> : <Unplug size={14}/>}{local ? paused ? '恢复采样' : '暂停采样' : '断开连接'}</button>}
        <button type="button" className="btn primary" onClick={()=>onDetails(false)}>完成</button>
      </>}>
        <section className={'desk-facts lv-status' + (ended || paused || busy ? ' ended':'') + (interrupted ? ' failed':'')}>
          <div className="lv-state" role="status"><i/><bdi>{name}</bdi><span>· {state}</span></div>
          <dl className="lv-meta">
            {stamp && <><dt>最后更新</dt><dd><time dateTime={stamp.iso}>{stamp.full}</time></dd></>}
            {refresh?.multi ? <><dt>刷新方式</dt><dd>多台同时刷新</dd></>
              : refresh && <><dt>{refresh.primary ? '刷新主机' : '正在刷新'}</dt><dd><bdi>{refresh.primary ? name : owner || '暂无'}</bdi></dd></>}
            <dt>采样轮数</dt><dd>{feed.seq} 轮</dd>
            <dt>采样间隔</dt><dd>{feed.period/1000} 秒</dd>
            <dt>数据源</dt><dd>{local ? 'Windows · 本机' : 'Linux · SSH'}</dd>
          </dl>
          {refresh?.multi ? !ended && <div className="desk-detail-refresh">
            <p>只控制这台服务器的监控，不影响其他服务器、文件传输或终端。</p>
            <RefreshAction control={refresh}/>
          </div> : refresh && <p>同一时间只刷新一台远程主机。查看其他主机时保留快照，切换刷新主机不影响文件传输或终端。</p>}
          {change && <label className="sv-check-line desk-detail-switch">
            <input type="checkbox" checked={extended} disabled={changing} onChange={event=>{
              setDetailError('')
              void change(event.target.checked).catch(err=>setDetailError(err.message))
            }}/>
            <span>GPU 进程与挂载点<small>每 30 秒更新进程和磁盘容量，从下一轮刷新生效。同一卷的容量只计一次。</small></span>
          </label>}
          {detailError && <p className="sv-issue" role="alert">{detailError}</p>}
          {!local && ended && <p>当前采样已经结束，保留最后取得的数据。</p>}
          {local && <p>离开本机监控会自动暂停采样，返回后自动恢复。手动暂停后需手动恢复。最小化或收进托盘不影响采样。</p>}
          <p>图表范围以最新样本为准。空白时段没有读数。CPU 和传输速率需要两个连续样本。</p>
          {!local && <p>磁盘与网络按可识别的整盘及网卡汇总。</p>}
        </section>
      </Modal>}
    </div>
  </div>
}
