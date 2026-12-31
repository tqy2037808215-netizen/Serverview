import { useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { Clock3, Pin, PinOff, ScanSearch } from 'lucide-react'
import { clock, STEP } from './scale'

export type ChartTarget={x:number;y:number;tick:number;plot:string}
type Props={
  target:ChartTarget
  close:(focus?:boolean)=>void
  compare:()=>void
  mark?:()=>void
  pinned:boolean
}

export function ChartMenu({target,compare,mark,pinned,close}:Props){
  const root=useRef<HTMLDivElement>(null)
  useLayoutEffect(()=>{
    const node=root.current!
    function place(){
      node.style.left=Math.max(5,Math.min(target.x,innerWidth-node.offsetWidth-5))+'px'
      node.style.top=Math.max(5,Math.min(target.y,innerHeight-node.offsetHeight-5))+'px'
    }
    function outside(e:Event){
      if(!node.contains(e.target as Node))close()
    }
    const dismiss=()=>close(true)
    place()
    node.querySelector('button')?.focus({preventScroll:true})
    const size=new ResizeObserver(place)
    size.observe(node)
    document.addEventListener('pointerdown',outside,true)
    document.addEventListener('focusin',outside,true)
    document.addEventListener('wheel',outside,{capture:true,passive:true})
    window.addEventListener('resize',place)
    window.addEventListener('blur',dismiss)
    document.addEventListener('visibilitychange',dismiss)
    return ()=>{
      size.disconnect()
      document.removeEventListener('pointerdown',outside,true)
      document.removeEventListener('focusin',outside,true)
      document.removeEventListener('wheel',outside,true)
      window.removeEventListener('resize',place)
      window.removeEventListener('blur',dismiss)
      document.removeEventListener('visibilitychange',dismiss)
    }
  },[target,close])
  return createPortal(<div role="menu" aria-label="图表操作" className="mon-inspect-menu panel" ref={root}
    onContextMenu={e=>{e.preventDefault();e.stopPropagation()}}
    onPointerDown={e=>e.stopPropagation()} onClick={e=>e.stopPropagation()}
    onKeyDown={e=>{
      e.stopPropagation()
      if(e.nativeEvent.isComposing||e.keyCode===229)return
      if(e.key==='Escape'||e.key==='Tab'){e.preventDefault();close(true);return}
      if(e.repeat&&(e.key==='Enter'||e.key===' ')){e.preventDefault();return}
      const items=[...e.currentTarget.querySelectorAll('button')]
      const i=items.indexOf(document.activeElement as HTMLButtonElement)
      const n=items.length
      const to=e.key==='Home'?0:e.key==='End'?n-1:e.key==='ArrowUp'?(i+n-1)%n:e.key==='ArrowDown'?(i+1)%n:-1
      if(to!==-1){e.preventDefault();items[to]?.focus()}
    }}>
    <div className="mon-menu-stamp"><Clock3 size={14}/><time dateTime={new Date(target.tick*STEP).toISOString()}>{clock(target.tick)}</time></div>
    <button type="button" role="menuitem" onClick={()=>{close(true);compare()}}>
      <ScanSearch size={16}/>按此时刻对照全部图表
    </button>
    {mark&&<button type="button" role="menuitem" onClick={()=>{close(true);mark()}}>
      {pinned?<PinOff size={16}/>:<Pin size={16}/>}{pinned?'取消本图标记':'标记本图读数'}
    </button>}
  </div>,document.body)
}
