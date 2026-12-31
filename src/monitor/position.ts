import { useLayoutEffect, useRef } from 'react'

export type Position = {
  top: number
  width?: number
  height?: number
  anchor?: string
  offset?: number
  pin?: boolean
}

/** An independently scrolling table or core map can be inside the
 * monitoring scrollport. Reveal the inner target first, then account for
 * the sticky toolbar without scrolling unrelated pages or taking focus. */
export function revealMonitorTarget(element:HTMLElement) {
  const target=element.matches('.mon-core-map')
    ?element.querySelector<HTMLElement>('.selected')??element
    :element.closest<HTMLElement>('.lp-search')??element
  if(!target.getClientRects().length)return
  function reveal(viewport:HTMLElement|null,header?:string) {
    if(!viewport?.clientHeight||target===viewport)return
    const bounds=viewport.getBoundingClientRect()
    const bar=header?viewport.querySelector(header)?.getBoundingClientRect():undefined
    const top=Math.max(bounds.top,bar?.bottom??bounds.top)
    const bottom=bounds.top+viewport.clientHeight
    const rect=target.getBoundingClientRect()
    const room=bottom-top
    let start=rect.top, end=rect.bottom
    if(target.matches('.lp-search')){
      // A search field just above the bottom edge leaves every match
      // outside the viewport. Include the column header and up to two rows.
      const panel=target.closest('.lp-processes')
      const list=panel?.querySelector('.mon-proc-table')
      const match=list?.querySelector('.mon-proc-row')
      const rows=match?match.getBoundingClientRect().height*2:0
      const head=list?.querySelector('.mon-proc-head')?.getBoundingClientRect()
      const result=panel?.querySelector('.lp-empty')?.getBoundingClientRect().bottom
        ??(head?head.bottom+rows:end)
      end=Math.min(Math.max(end,result),start+Math.max(rect.height,room-8))
    }else{
      const row=target.closest('.mon-gpu-row')?.getBoundingClientRect()
      if(row&&row.height+8<=room){start=row.top;end=row.bottom}
    }
    const pad=Math.max(0,Math.min(4,(room-(end-start))/2))
    if(start<top||end-start>room)viewport.scrollTop+=start-top-pad
    else if(end>bottom)viewport.scrollTop+=end-bottom+pad
  }
  if(!target.closest('.mon-proc-head'))reveal(target.closest('.mon-proc-table'),'.mon-proc-head')
  reveal(target.closest('.mon-core-map'))
  reveal(target.closest('.mon-scroll'),'.mon-tools')
}

// Keep the original position when a wider viewport temporarily clamps scrollTop.
// Only user scrolling or a new focus point should replace the saved coordinates.
export function useReadingPosition(active: boolean, preferred: string | undefined, saved: Position, followFocus=false) {
  const ref = useRef<HTMLDivElement>(null)
  const pin = useRef(preferred)
  const fromLayout = useRef<number | undefined>(undefined)
  const capture = useRef<() => void>(() => {})

  useLayoutEffect(() => {
    const root = ref.current
    if (!active || !root) return
    const toolbar = root.querySelector<HTMLElement>('.mon-tools')!
    const marker = (name?: string) => name ? root.querySelector<HTMLElement>('[data-reading="' + name + '"]') : null
    const edges = () => ({ start: toolbar.getBoundingClientRect().bottom, end: root.getBoundingClientRect().bottom })
    let width = 0, height = 0
    let tracked:HTMLElement|null=null, pending=0
    function trackFocus(){
      const target=document.activeElement
      if(!followFocus||!(target instanceof HTMLElement)||!root!.contains(target)||target.closest('dialog,.mon-tools')){
        tracked=null
        return
      }
      let {start,end}=edges()
      const viewport=target.closest<HTMLElement>('.mon-proc-table,.mon-core-map')
      const cell=target.matches('.mon-core-map')?target.querySelector<HTMLElement>('.selected'):null
      const rect=(cell??target).getBoundingClientRect()
      if(viewport){
        const bounds=viewport.getBoundingClientRect()
        const header=target.matches('.mon-proc-row')?viewport.querySelector('.mon-proc-head'):null
        start=Math.max(start,header?.getBoundingClientRect().bottom??bounds.top)
        end=Math.min(end,bounds.bottom)
      }
      // Scrolling away intentionally cancels keyboard follow on resize.
      tracked=end>start&&rect.bottom>start&&rect.top<end?target:null
    }
    function innerScroll(event:Event){
      const viewport=event.target
      // Reflow can scroll an inner list before the outer resize observer
      // has run. That is not a decision by the user to leave the selection.
      if(pending || root!.clientWidth!==width || root!.clientHeight!==height)return
      if(viewport instanceof HTMLElement && viewport.matches('.mon-proc-table,.mon-core-map') &&
        viewport.contains(document.activeElement))trackFocus()
    }
    function record() {
      trackFocus()
      const { start, end } = edges()
      const candidate = marker(pin.current)
      const rect = candidate?.getBoundingClientRect()
      const visible = rect && rect.bottom > start + 12 && rect.top < end - 12
      const top = root!.scrollTop
      const anchor = visible ? candidate : top <= 1 ? null :
        Array.from(root!.querySelectorAll<HTMLElement>('[data-reading]')).find(node => {
          const r = node.getBoundingClientRect()
          return r.bottom > start + 4 && r.top < end
        })
      Object.assign(saved, {
        top, width: root!.clientWidth, height: root!.clientHeight,
        anchor: anchor?.dataset.reading, offset: anchor ? anchor.getBoundingClientRect().top - start : 0,
        pin: !!visible,
      })
    }
    capture.current = record
    function resized() {
      const box = root!
      if (!box.clientHeight || !box.clientWidth) return
      if (box.clientWidth === width && box.clientHeight === height) return
      width = box.clientWidth
      height = box.clientHeight
      let top = saved.top
      const anchor = marker(saved.anchor)
      if (anchor && (width !== saved.width || height !== saved.height)) {
        const { start, end } = edges()
        const rect = anchor.getBoundingClientRect()
        const rowTop = rect.top - start + box.scrollTop
        const room = end - start
        if (saved.pin) {
          // A selected/locked row that was visible should remain entirely in
          // view if possible. Keep the top of the page when it already fits.
          const pad = Math.min(12, Math.max(0, (room - rect.height) / 2))
          const min = rowTop + rect.height - room + pad
          const max = rowTop - pad
          top = max >= min ? Math.max(min, Math.min(saved.top, max)) : rowTop
        } else top = rowTop - (saved.offset ?? 0)
      }
      box.scrollTop = top
      if(tracked&&tracked===document.activeElement){
        const target=tracked
        revealMonitorTarget(target)
        // Core column count and table row height can settle one layout later.
        cancelAnimationFrame(pending)
        pending=requestAnimationFrame(()=>{
          pending=0
          if(tracked!==target||document.activeElement!==target||!box.clientHeight)return
          revealMonitorTarget(target)
          fromLayout.current=box.scrollTop
        })
      }
      fromLayout.current = box.scrollTop
      if (saved.width == null) record()
    }
    function scrolled() {
      if (!root!.clientHeight || width !== root!.clientWidth || height !== root!.clientHeight) return
      if (Math.abs((fromLayout.current ?? -10) - root!.scrollTop) < 1) return
      fromLayout.current = undefined
      record()
    }
    resized()
    const observer = new ResizeObserver(resized)
    observer.observe(root)
    root.addEventListener('scroll', scrolled, { passive: true })
    if(followFocus){
      root.addEventListener('focusin',trackFocus)
      root.addEventListener('scroll',innerScroll,{capture:true,passive:true})
    }
    return () => {
      cancelAnimationFrame(pending)
      observer.disconnect()
      root.removeEventListener('scroll', scrolled)
      root.removeEventListener('focusin',trackFocus)
      root.removeEventListener('scroll',innerScroll,true)
    }
  }, [active, saved, followFocus])

  useLayoutEffect(() => {
    if (pin.current === preferred) return
    pin.current = preferred
    if (active) capture.current()
  }, [active, preferred])
  return ref
}
