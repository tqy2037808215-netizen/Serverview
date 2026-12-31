import { useId, useLayoutEffect, useRef } from 'react'
import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'

export function DisclosureTriangle() {
  return <svg className="sv-disclosure" viewBox="0 0 16 16" width="17" height="17" aria-hidden="true">
    <path fill="currentColor" d="M5 3.7a.7.7 0 0 1 1.1-.57l6 4.3a.7.7 0 0 1 0 1.14l-6 4.3A.7.7 0 0 1 5 12.3z"/>
  </svg>
}

type IconButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { label: string }

export function IconButton({ label, className = '', children, ...props }: IconButtonProps) {
  return (
    <button type="button" className={'icon-btn ' + className} title={label} aria-label={label} {...props}>
      {children}
    </button>
  )
}

type ModalProps = {
  title: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  width?: number
  className?: string
}

/** 用原生模态层隔离背景内容的焦点与滚动。取消只走发起者的回调。 */
export function Modal({ title, onClose, children, footer, width = 480, className = '' }: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const outside = useRef(false)
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    dialog.querySelector<HTMLElement>('[data-autofocus]')?.focus()
    return () => dialog.close()
  }, [])
  return createPortal(
    <dialog
      aria-labelledby={titleId}
      ref={ref}
      className={'sv-modal ' + className}
      style={{ width }}
      onCancel={event => { event.preventDefault(); event.stopPropagation(); onClose() }}
      onClickCapture={event => {
        // A double click can straddle dialogs or replace a submit button
        // with a confirmation at the same coordinates. Require a new click.
        const target=event.target as HTMLElement
        if(event.detail>1 && target.closest('button') && target.closest('dialog')===ref.current){
          event.preventDefault()
          event.stopPropagation()
        }
      }}
      onKeyDownCapture={event=>{
        const target=event.target as HTMLElement
        if(!event.repeat||target.closest('dialog')!==ref.current)return
        if((event.key==='Enter'&&!target.closest('textarea,[contenteditable=true]'))||
            (event.key===' '&&target.closest('button'))){
          event.preventDefault()
          event.stopPropagation()
        }
      }}
      onKeyDown={event=>{
        if(event.defaultPrevented||event.ctrlKey||event.altKey||event.metaKey||
           event.nativeEvent.isComposing||event.keyCode===229)return
        const dialog=event.currentTarget
        if((event.target as Element).closest('dialog')!==dialog)return
        // Repeated native dialog cancellations can become non-cancelable.
        // Keep the owner's busy/unsaved checks in control of dismissal.
        if(event.key==='Escape'){
          const field=event.target
          if(field instanceof HTMLInputElement&&field.type==='search'&&field.value)return
          event.preventDefault()
          event.stopPropagation()
          if(!event.repeat)onClose()
          return
        }
        if(event.key!=='Tab')return
        // Native dialogs sometimes tab out to the browser chrome. In WebView
        // that leaves the keyboard on an invisible host. Wrap at the edges,
        // recalculating when a confirmation is dynamically enabled.
        const controls=Array.from(dialog.querySelectorAll<HTMLElement>('button,input,select,textarea,a[href],[tabindex],[contenteditable=true]'))
          .filter(node=>node.tabIndex>=0&&!node.matches(':disabled')&&!node.closest('[inert]')&&node.getClientRects().length&&
            getComputedStyle(node).visibility!=='hidden')
        const current=document.activeElement
        if(!controls.length||current!==(event.shiftKey?controls[0]:controls.at(-1))&&current!==dialog)return
        event.preventDefault()
        const next=event.shiftKey?controls.at(-1):controls[0]
        next?.focus()
      }}
      onPointerDown={event => { outside.current = event.target === ref.current }}
      onPointerUp={event => { outside.current = outside.current && event.target === ref.current }}
      onPointerCancel={()=>{outside.current=false}}
      onClick={event => {
        if (outside.current && event.target === ref.current) onClose()
        outside.current = false
      }}
    >
      <div className="sv-dialog-inner">
        <header className="sv-dialog-head">
          <h2 id={titleId}>{title}</h2>
          <IconButton label="关闭" className="sm" onClick={onClose}><X size={17} /></IconButton>
        </header>
        <div className="sv-dialog-body">{children}</div>
        {footer != null && <footer className="sv-dialog-foot">{footer}</footer>}
      </div>
    </dialog>,
    document.body,
  )
}
