import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { KeyboardEvent, MouseEvent, PointerEvent } from 'react'
import type { Timeline } from './Trend'
import type { ChartTarget } from './ChartMenu'
import { hitCurve, sampleAtTick, type PlotCurve } from './inspection'
import { clamp } from './scale'
import { nearestPoint } from './series'

type Press={
  pointer:number
  start:number|undefined
  hit:number|undefined
  x:number
  y:number
  dragging:boolean
  events:AbortController
}

export function useTrendInteraction(timeline:Timeline, curves:PlotCurve[], id:string, plot:string,
  anchor:string, width:number, height:number){
  const {samples,positions,locked,hover,drag,select,commit,reset,visible}=timeline
  const area=useRef<HTMLDivElement>(null)
  const pressed=useRef<Press|null>(null)
  const pointerX=useRef<number|null>(null)
  const [pointer,setPointer]=useState<number|null>(null)
  const [menu,setMenu]=useState<ChartTarget|null>(null)
  const mark=useSyncExternalStore(hover.subscribe,()=>hover.snapshot(plot))
  const firstValid=Math.max(0,samples.findIndex(p=>!p.padding))
  const last=samples.length-1
  const marked=mark?sampleAtTick(samples,mark.tick):-1
  const pinned=marked>=0&&locked===null&&!drag
  const menuPoint=menu&&menu.plot===plot?sampleAtTick(samples,menu.tick):-1
  const here=pointer!==null
  const index=clamp(drag?.to??locked??(menuPoint>=0?menuPoint:pinned?marked:pointer??last),firstValid,last)
  const cursor=!!drag||locked!==null||here||pinned||menuPoint>=0
  const showTip=visible&&!menu&&(pinned?!mark?.muted:here)
  const closeMenu=useCallback((focus=false)=>{
    setMenu(null)
    if(focus)area.current?.focus({preventScroll:true})
  },[])
  const releaseCapture=useCallback(()=>{
    const press=pressed.current
    pressed.current=null
    press?.events.abort()
    if(press&&area.current?.hasPointerCapture(press.pointer))area.current.releasePointerCapture(press.pointer)
  },[])
  useLayoutEffect(()=>()=>{
    hover.release(setPointer)
    releaseCapture()
  },[hover,plot,releaseCapture])
  useLayoutEffect(()=>{
    if(!visible||drag&&drag.source!==id||pressed.current?.dragging&&!drag)releaseCapture()
    if(menu&&(!visible||menuPoint<0||!!drag))closeMenu(visible&&!drag)
    if(mark&&visible&&marked<0)hover.clearMark()
  },[visible,drag,id,releaseCapture,menu,menuPoint,closeMenu,mark,marked,hover])

  function pointAt(clientX:number,rect:DOMRect,extend=false){
    const x=(clientX-rect.left)/Math.max(1,rect.width)
    if(!extend&&firstValid&&x<positions[firstValid]-5/rect.width)return -1
    return Math.max(firstValid,nearestPoint(x,positions))
  }
  // Hover follows the pointer's X coordinate when a new sample arrives.
  // Pins and context menus instead follow the exact original timestamp.
  useLayoutEffect(()=>{
    if(!here||drag||pinned||locked!==null||pointerX.current===null||!area.current)return
    const rect=area.current.getBoundingClientRect()
    const x=pointerX.current
    const at=rect.width&&x>=rect.left&&x<=rect.right?pointAt(x,rect):-1
    if(at!==pointer)hover.update(plot,setPointer,at<0?null:at)
  },[samples,here,drag,locked,width,pinned,hover,plot])
  function pin(tick:number){
    // Deliberate inspection inside a zoom gets its own full minute. Mouse
    // movement, focus changes, page scroll and live data never extend it.
    if(timeline.zoomed&&locked===null)timeline.inspectZoom()
    hover.pin(plot,tick)
  }
  function preview(at:number|null){
    hover.update(plot,setPointer,at)
  }
  function move(event:PointerEvent<HTMLDivElement>){
    if(!event.isPrimary||menu||drag&&drag.source!==id)return
    const press=pressed.current
    pointerX.current=event.clientX
    const at=pointAt(event.clientX,event.currentTarget.getBoundingClientRect(),!!press)
    if(!press){
      if(at<0)preview(null)
      else if(pointer!==at)preview(at)
      return
    }
    if(press.pointer!==event.pointerId||press.start===undefined)return
    const from=sampleAtTick(samples,press.start)
    if(from<0)return
    if(!press.dragging&&(Math.abs(event.clientX-press.x)<=6||Math.abs(at-from)<2))return
    press.dragging=true
    if(!drag||drag.to!==at)select({source:id,from,to:at})
  }
  function down(event:PointerEvent<HTMLDivElement>){
    if(event.button!==0||!event.isPrimary||drag||pressed.current||!width||!height)return
    const rect=event.currentTarget.getBoundingClientRect()
    const at=pointAt(event.clientX,rect)
    const hit=hitCurve(curves,positions,width,height,
      (event.clientX-rect.left)*width/rect.width,(event.clientY-rect.top)*height/rect.height,
      event.pointerType==='touch'?11:6)
    // Never enter range selection on simple pointer-down. Even a long
    // press must leave the live view and the other charts free to update.
    try{event.currentTarget.setPointerCapture(event.pointerId)}catch{return}
    const events=new AbortController()
    pressed.current={pointer:event.pointerId,x:event.clientX,y:event.clientY,
      start:samples[at]?.tick,hit:samples[hit]?.tick,dragging:false,events}
    // A press can lose its target before the pointer has travelled far
    // enough to start a drag. Do not commit the subsequent stray release.
    const options={signal:events.signal,passive:true}
    window.addEventListener('blur',cancel,options)
    window.addEventListener('resize',cancel,options)
    document.addEventListener('visibilitychange',cancel,options)
    document.addEventListener('wheel',cancel,{...options,capture:true})
    pointerX.current=event.clientX
    if(at>=0)preview(at)
  }
  function up(event:PointerEvent<HTMLDivElement>){
    const press=pressed.current
    if(!press||press.pointer!==event.pointerId||event.button!==0)return
    const dx=Math.abs(event.clientX-press.x)
    const end=pointAt(event.clientX,event.currentTarget.getBoundingClientRect(),true)
    const from=press.start===undefined?-1:sampleAtTick(samples,press.start)
    releaseCapture()
    pointerX.current=null
    hover.clear()
    if(from>=0&&dx>6&&Math.abs(from-end)>=2){
      commit(from,end,anchor)
      return
    }
    if(press.dragging)select(null)
    if(press.dragging||dx>6||Math.abs(event.clientY-press.y)>6)return
    if(locked!==null)reset()
    const tick=press.hit
    if(tick===undefined||tick===mark?.tick||sampleAtTick(samples,tick)<0)hover.clearMark()
    else pin(tick)
  }
  function cancel(){
    if(!pressed.current)return
    const wasDrag=pressed.current.dragging
    releaseCapture()
    if(wasDrag)select(null)
    preview(null)
  }
  function lost(event:PointerEvent<HTMLDivElement>){
    if(pressed.current?.pointer===event.pointerId)cancel()
  }
  function showMenu(at:number,x:number,y:number){
    if(at<0||drag||!visible||samples[at]?.padding||!samples[at])return
    cancel()
    hover.clear()
    setMenu({x,y,tick:samples[at].tick,plot})
  }
  function context(event:MouseEvent<HTMLDivElement>){
    event.preventDefault()
    event.stopPropagation()
    const rect=event.currentTarget.getBoundingClientRect()
    if(event.clientX===0&&event.clientY===0)showMenu(index,rect.left+rect.width*positions[index],rect.top+rect.height/2)
    else showMenu(pointAt(event.clientX,rect),event.clientX,event.clientY)
  }
  function keydown(event:KeyboardEvent<HTMLDivElement>){
    if(event.nativeEvent.isComposing||event.keyCode===229||event.altKey||event.metaKey||event.ctrlKey||drag)return
    if(event.key==='ContextMenu'||event.shiftKey&&event.key==='F10'){
      event.preventDefault()
      const rect=event.currentTarget.getBoundingClientRect()
      showMenu(index,rect.left+rect.width*positions[index],rect.top+rect.height/2)
      return
    }
    if(event.shiftKey)return
    let next=index
    switch(event.key){
      case 'ArrowLeft':case 'ArrowDown':next--;break
      case 'ArrowRight':case 'ArrowUp':next++;break
      case 'Home':next=firstValid;break
      case 'End':next=last;break
      case 'Escape':
        if(pinned){event.preventDefault();hover.clearMark()}
        return
      default:return
    }
    event.preventDefault()
    next=clamp(next,firstValid,last)
    if(locked!==null)commit(next,next,anchor)
    else pin(samples[next].tick)
  }
  const actions=menu&&menuPoint>=0&&visible?{
    target:menu,close:closeMenu,pinned:!!pinned,
    compare:()=>commit(menuPoint,menuPoint,anchor),
    mark:locked!==null?undefined:pinned?hover.clearMark:()=>pin(menu.tick),
  }:null
  return {area,index,firstValid,pinned,cursor,showTip,actions,handlers:{
    onPointerMove:move,onPointerDown:down,onPointerUp:up,onPointerCancel:lost,onLostPointerCapture:lost,
    onPointerLeave:()=>{if(!pressed.current)preview(null)},onContextMenu:context,onKeyDown:keydown,
  }}
}
