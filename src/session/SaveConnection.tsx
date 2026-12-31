import { useId, useLayoutEffect, useRef, useState } from 'react'
import { ChevronUp, PlugZap, Save } from 'lucide-react'

export type SaveMode = 'save' | 'saveConnect'

/** Keep the normal login a single action. Both persistent actions require
 * an explicit choice, and neither of them receives the credential field. */
export function SaveConnection({ onChoose }: { onChoose: (mode: SaveMode) => void }) {
  const [open, show] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const choices = useRef<HTMLDivElement>(null)
  const id = useId()
  useLayoutEffect(() => {
    if (!open) return
    const outside = (event: Event) => {
      const node = event.target as Node
      if (!choices.current?.contains(node) && !trigger.current?.contains(node)) show(false)
    }
    const dismiss = () => show(false)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside, true)
    window.addEventListener('blur', dismiss)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside, true)
      window.removeEventListener('blur', dismiss)
    }
  }, [open])
  function dismiss() {
    show(false)
    trigger.current?.focus({ preventScroll: true })
  }
  function choose(mode: SaveMode) {
    dismiss()
    onChoose(mode)
  }
  return <>
    <button ref={trigger} className="btn desk-save-options" type="button" aria-expanded={open}
      aria-controls={open ? id : undefined} title="保存并连接，或仅保存主机资料"
      onClick={() => show(v => !v)}
      onKeyDown={e => {
        if (open && e.key === 'Escape') { e.preventDefault(); dismiss() }
      }}>
      保存<ChevronUp size={14}/>
    </button>
    {open && <div ref={choices} id={id} className="desk-save-choices" role="group" aria-label="保存主机"
      onKeyDown={e => {
        if (e.key === 'Escape') { e.preventDefault(); dismiss() }
      }}>
      <button type="button" aria-label="保存并连接" onClick={() => choose('saveConnect')}>
        <PlugZap size={16}/><span>保存并连接<small>登录成功后保存资料和指纹</small></span>
      </button>
      <button type="button" aria-label="仅保存" onClick={() => choose('save')}>
        <Save size={16}/><span>仅保存<small>保存到本机，不发起登录</small></span>
      </button>
    </div>}
  </>
}
