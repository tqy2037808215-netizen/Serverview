import { chartMinutes, rangeLabel } from '../monitor/ChartRange'
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Activity, AppWindow, ArrowUpCircle, CircleAlert, Info, Palette, RotateCcw, SquareTerminal } from 'lucide-react'
import { AppearanceControls, defaults, type Preferences } from '../shell/Preferences'
import { Modal } from '../ui'
import { desktopDefaults, type DesktopOptions } from './options'
import { SoftwareUpdate } from './SoftwareUpdate'
import type { SoftwareUpdates } from './updates'
import './settings.css'

type Props = {
  prefs: Preferences
  onPreview: (value: Preferences) => void
  options: DesktopOptions
  singleKeeper?: string
  trayAvailable: boolean
  onSave: (value: DesktopOptions, replaceAll: boolean) => void
  onClose: () => void
  extra: ReactNode
  software?: { controller: SoftwareUpdates; current: string; badge: string; start: boolean; blocked: string; connected: boolean }
  onDraft: (changed:boolean) => void
}

const defaultTabs = [
  { key: 'appearance', label: '外观', title: '外观设置', icon: Palette },
  { key: 'window', label: '窗口与托盘', title: '窗口与托盘', icon: AppWindow },
  { key: 'monitor', label: '监控', title: '监控设置', icon: Activity },
  { key: 'workspace', label: '文件与终端', title: '文件与终端', icon: SquareTerminal },
] as const
const updateTab = { key:'updates', label:'软件更新', title:'软件更新', icon:ArrowUpCircle }
const fullTabs = [...defaultTabs,updateTab]
const shortLabels = ['外观','托盘','监控','文件终端','更新']

type SwitchKey = { [K in keyof DesktopOptions]: DesktopOptions[K] extends boolean ? K : never }[keyof DesktopOptions]
const fontSizes = Array.from({ length: 14 }, (_, i) => i + 11)
const historySizes = [1000, 3000, 5000, 10000] as const

function Choice<T extends number>({ title, note, choices, value, format, onChange, sample }: {
  title: string
  note?: string
  choices: readonly T[]
  value: T
  format: (n: T) => string
  onChange: (value: T) => void
  sample?: ReactNode
}) {
  const id = useId()
  return <label className="ds-row">
    <span className="ds-label">
      <span id={id}>{title}</span>
      {note && <small id={id + '-note'}>{note}</small>}
    </span>
    {sample}
    <select className="input" aria-labelledby={id} aria-describedby={note ? id + '-note' : undefined}
      value={value} onChange={e => {
        const next = choices[e.currentTarget.selectedIndex]
        if (next !== undefined) onChange(next)
      }}>
      {choices.map(n => <option key={n} value={n}>{format(n)}</option>)}
    </select>
  </label>
}

export function DesktopSettings({ prefs, onPreview, options, singleKeeper, trayAvailable, onSave, onClose, extra, software, onDraft }: Props) {
  const [draft, setDraft] = useState(options)
  const [reset, setReset] = useState(false)
  const replaceAll = useRef(false)
  const categories = software ? fullTabs : defaultTabs
  const [active, setActive] = useState(software?.start ? defaultTabs.length : 0)
  const original = useRef(prefs).current
  const changed = prefs.theme!==original.theme || prefs.density!==original.density ||
    (Object.keys(options) as (keyof DesktopOptions)[]).some(key=>draft[key]!==options[key])
  useLayoutEffect(()=>{ onDraft(changed) }, [changed,onDraft])
  useLayoutEffect(()=>()=>onDraft(false), [onDraft])
  const [narrow, setNarrow] = useState(() => matchMedia('(max-width: 600px)').matches)
  const tabs = useRef<HTMLDivElement>(null)
  const id = useId()
  const tabId = (i: number) => id + '-tab-' + i
  const panelId = (i: number) => id + '-panel-' + i

  useLayoutEffect(() => {
    const query = matchMedia('(max-width: 600px)')
    const update = () => setNarrow(query.matches)
    const dialog = tabs.current!.closest('dialog')!
    function reveal() {
      const target = document.activeElement
      if (!(target instanceof HTMLElement) || !dialog.contains(target)) return
      const pane = target.closest<HTMLElement>('.ds-panel, .ds-tabs')
      if (!pane || !pane.clientHeight) return
      const bounds = pane.getBoundingClientRect()
      const row = (target.closest('.ds-row') ?? target).getBoundingClientRect()
      const rect = row.height <= pane.clientHeight ? row : target.getBoundingClientRect()
      if (rect.top < bounds.top) pane.scrollTop += rect.top - bounds.top - 4
      else if (rect.bottom > bounds.bottom) pane.scrollTop += rect.bottom - bounds.bottom + 4
    }
    const observer = new ResizeObserver(reveal)
    dialog.querySelectorAll('.ds-panel, .ds-tabs').forEach(el => observer.observe(el))
    query.addEventListener('change', update)
    return () => {
      observer.disconnect()
      query.removeEventListener('change', update)
      // Native dialogs restore the opener unless it disappeared at a
      // breakpoint. Only intervene if no other dialog or control took focus.
      queueMicrotask(() => {
        if (document.activeElement !== document.body || document.querySelector('dialog[open]')) return
        const triggers = document.querySelectorAll<HTMLButtonElement>('.sv-side-bottom [aria-label="设置"], .sv-mobile-settings')
        Array.from(triggers).find(el => el.getClientRects().length)?.focus({ preventScroll: true })
      })
    }
  }, [])

  useLayoutEffect(() => {
    if (active !== 1 || trayAvailable) return
    const focus = document.activeElement
    if (focus === document.body || focus?.matches('.ds-row:disabled')) {
      tabs.current?.querySelector<HTMLButtonElement>('[aria-selected=true]')?.focus()
    }
  }, [active, trayAvailable])

  function move(e: KeyboardEvent<HTMLDivElement>) {
    if (e.altKey || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return
    let next = active
    switch (e.key) {
      case 'Home': next = 0; break
      case 'End': next = categories.length - 1; break
      case 'ArrowLeft': case 'ArrowUp': next = (active + categories.length - 1) % categories.length; break
      case 'ArrowRight': case 'ArrowDown': next = (active + 1) % categories.length; break
      default: return
    }
    e.preventDefault()
    setActive(next)
    tabs.current?.querySelectorAll('button')[next]?.focus()
  }

  function edit(value: Partial<DesktopOptions>) {
    setReset(false)
    setDraft(previous => ({ ...previous, ...value }))
  }
  function restore() {
    replaceAll.current = true
    setDraft(desktopDefaults)
    onPreview(defaults)
    setReset(true)
  }
  function toggle(key: SwitchKey, label: string, note?: ReactNode, disabled = false) {
    const name = id + '-' + key
    return <button type="button" role="switch" className="ds-row" aria-labelledby={name}
      aria-describedby={note ? name + '-note' : undefined} aria-checked={draft[key]}
      disabled={disabled} onKeyDown={e => {
        if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault()
      }} onClick={() => edit({ [key]: !draft[key] })}>
      <span className="ds-label">
        <span id={name}>{label}</span>
        {note && <small id={name + '-note'} aria-live={key === 'multiRefresh' ? 'polite' : undefined}>{note}</small>}
      </span>
      <span className="ds-switch" aria-hidden="true" />
    </button>
  }

  const refreshNote = draft.multiRefresh
    ? <>{!options.multiRefresh && '保存后，'}已连接和新登录的服务器会自动刷新，已手动暂停的除外。</>
    : !options.multiRefresh
      ? '默认一次只刷新一台服务器。开启后可逐台暂停或继续刷新。'
      : singleKeeper
        ? <>保存后仅「<bdi>{singleKeeper}</bdi>」继续刷新，其他服务器暂停。</>
        : '当前没有服务器在刷新，保存后仍保持暂停。'

  return <Modal title={categories[active].title} width={738} className="sv-preferences desktop-settings"
    onClose={onClose} footer={<>
      <button type="button" className="btn ghost sv-push" aria-describedby={id + '-reset'}
        title="恢复全部设置的默认值，保留主机和会话" onClick={restore}>
        <RotateCcw size={14} />恢复默认
      </button>
      <span className={'ds-reset-note' + (reset ? ' applied' : '')} id={id + '-reset'} role="status">
        {reset ? '全部设置已重置，保存后生效。主机和会话不变。' : '重置所有分类，保留主机和会话。'}
      </span>
      <button type="button" className="btn" onClick={onClose}>取消</button>
      <button type="button" className="btn primary" onClick={() => onSave(draft, replaceAll.current)}>保存</button>
    </>}>
    <div className={software ? "ds-tabs ds-has-updates" : "ds-tabs"} role="tablist" aria-label="设置分类" aria-orientation={narrow ? 'horizontal' : 'vertical'}
      onKeyDown={move} ref={tabs}>
      {categories.map(({ key, label, icon: Icon }, i) =>
        <button type="button" role="tab" key={key} id={tabId(i)} aria-controls={panelId(i)}
          aria-selected={active === i} tabIndex={active === i ? 0 : -1}
          data-autofocus={active === i ? '' : undefined} onClick={() => setActive(i)}
          data-update-badge={key==='updates' && software?.badge || undefined} aria-label={label}>
          <Icon size={17} />{software ? <><span className="ds-tab-full">{label}</span><span className="ds-tab-short">{shortLabels[i]}</span></> : label}
        </button>)}
    </div>
    <div className="ds-panel" role="tabpanel" id={panelId(0)} aria-labelledby={tabId(0)} hidden={active !== 0}>
      <div className="sv-form ds-appearance">
        <AppearanceControls prefs={prefs} onPreview={value => { setReset(false); onPreview(value) }} />
        <p className="sv-helper">选择后即时预览，取消可还原外观。</p>
        {extra}
      </div>
    </div>
    <div className="ds-panel" role="tabpanel" id={panelId(1)} aria-labelledby={tabId(1)} hidden={active !== 1}
      tabIndex={trayAvailable ? undefined : 0}>
      {!trayAvailable && <p className="ds-info unavailable" role="status">
        <CircleAlert size={16} />当前无法使用系统托盘，窗口仍可正常最小化和关闭。
      </p>}
      {toggle('trayOnMinimize', '最小化时收起到托盘', '收起后隐藏任务栏按钮。', !trayAvailable)}
      {toggle('trayOnClose', '关闭窗口时收起到托盘', '点窗口关闭按钮时继续在后台运行。', !trayAvailable)}
      {toggle('trayActivity', '在托盘显示活动数量', '只显示连接、传输和终端会话的数量，不显示主机名。', !trayAvailable)}
      {trayAvailable && <div className="ds-info">
        <Info size={16} /><p>最小化或收起到托盘后，监控按原间隔采集，传输和终端会话继续。右键托盘图标可暂停远程刷新或退出。</p>
      </div>}
    </div>
    <div className="ds-panel ds-monitor" role="tabpanel" id={panelId(2)} aria-labelledby={tabId(2)} hidden={active !== 2}>
      {toggle('multiRefresh', '多台服务器同时刷新', refreshNote)}
      {toggle('localOnStartup', '启动时监控本机', '下次启动工作台时生效。')}
      <Choice title="默认图表范围" note="仅用于新图表，每 5 秒采样一次。" choices={chartMinutes} value={draft.initialRange}
        format={rangeLabel} onChange={initialRange => edit({ initialRange })} />
      {toggle('collectDetails', '采集 GPU 进程与挂载点', '新登录时生效。已连接的主机可在采集详情中单独调整。')}
      <div className="ds-info"><Info size={16} /><p>本机独立刷新。{draft.multiRefresh
        ? '可在监控页或主机右键菜单逐台控制。不会自动登录。'
        : options.multiRefresh
          ? '优先保留正在刷新的当前主机，不影响连接、文件和终端。'
          : '切换浏览不会更换正在刷新的服务器。'}</p></div>
    </div>
    <div className="ds-panel" role="tabpanel" id={panelId(3)} aria-labelledby={tabId(3)} hidden={active !== 3}>
      <h3>文件</h3>
      {toggle('fileHints', '悬停显示文件信息')}
      {toggle('wrapText', '文本默认自动换行', '用于新打开的文本文件。')}
      <h3>终端</h3>
      <Choice title="终端字号" choices={fontSizes} value={draft.terminalFont} format={n => n + ' px'}
        sample={<span aria-hidden="true" className="ds-sample" style={{ fontSize: draft.terminalFont }}>Aa 12</span>}
        onChange={terminalFont => edit({ terminalFont })} />
      {toggle('cursorBlink', '光标闪烁')}
      <Choice title="回看行数" note="仅对新建的终端会话生效。" choices={historySizes} value={draft.scrollback}
        format={n => n.toLocaleString('zh-CN') + ' 行'} onChange={scrollback => edit({ scrollback })} />
    </div>
    {software&&<div className="ds-panel" role="tabpanel" id={panelId(4)} aria-labelledby={tabId(4)} hidden={active!==4}>
      <SoftwareUpdate active={active===4} updates={software.controller} current={software.current} connected={software.connected}
        blocked={changed?'设置尚未保存。请先保存设置或取消更改。':software.blocked}
        toggle={toggle('autoCheckUpdates','自动检查更新','每天在前台检查一次 GitHub 发行版，确认后才下载和安装。')} />
    </div>}
  </Modal>
}
