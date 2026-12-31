import { lineSegments, type ChartPoint, type Metric } from './series'
import { clamp } from './scale'

export type PlotCurve = {key:Metric; max:number; values:(number|null)[]}

// An inspection refers to an observation, never to its old offset in a
// moving window. Padding can acquire the tick of an evicted observation.
export function sampleAtTick(samples:ChartPoint[],tick:number){
  let lo=0,hi=samples.length
  while(lo<hi){
    const mid=(lo+hi)>>>1
    if(samples[mid].tick<tick)lo=mid+1
    else hi=mid
  }
  return samples[lo]?.tick===tick&&!samples[lo].padding?lo:-1
}

// Only run on a press, not on mouse movement. Use the same decimation,
// rounding and steps as buildPath. A projection onto a segment selects
// one of its real endpoints. Never invent a reading or cross a gap.
export function hitCurve(curves:PlotCurve[],positions:number[],width:number,height:number,
  x:number,y:number,radius:number){
  if(!(width>0&&height>0&&radius>=0&&Number.isFinite(x)&&Number.isFinite(y)))return -1
  let best=radius*radius, chosen=-1
  function consider(ax:number,ay:number,bx:number,by:number,a:number,b:number){
    if(x<Math.min(ax,bx)-radius||x>Math.max(ax,bx)+radius)return
    const dx=bx-ax,dy=by-ay
    const t=clamp(((x-ax)*dx+(y-ay)*dy)/(dx*dx+dy*dy||1),0,1)
    const distance=(x-ax-dx*t)**2+(y-ay-dy*t)**2
    if(distance<best||chosen===-1&&distance<=best){
      best=distance
      chosen=t<.5?a:b
    }
  }
  for(const {key,values,max} of curves){
    if(!(max>0))continue
    for(const path of lineSegments(values,width)){
      let previous=path[0]
      let ax=0,ay=0
      for(const i of path){
        const bx=Math.round(positions[i]*width*10)/10
        const by=Math.round((1-clamp(values[i]!/max,0,1))*height*10)/10
        if(i===path[0])consider(bx,by,bx,by,i,i)
        else if(key==='used'&&ay!==by){
          consider(ax,ay,bx,ay,previous,previous)
          consider(bx,ay,bx,by,previous,i)
        }else consider(ax,ay,bx,by,previous,i)
        previous=i
        ax=bx
        ay=by
      }
    }
  }
  return chosen
}

type Preview=(index:number|null)=>void
type Mark={plot:string;tick:number;until:number;muted:boolean}
export const inspectionLifetime=60_000

// One lightweight mark per host. Only the affected plots subscribe to a
// change. No telemetry, host names or historical frames are retained here.
export class ChartInspection {
  private owner?:Preview
  private mark:Mark|null=null
  private readonly listeners=new Set<()=>void>()
  private timer?:ReturnType<typeof setTimeout>
  subscribe=(listener:()=>void)=>{
    this.listeners.add(listener)
    return ()=>{this.listeners.delete(listener)}
  }
  snapshot=(plot:string)=>this.mark?.plot===plot?this.mark:null
  private publish(mark:Mark|null){
    this.mark=mark
    for(const notify of this.listeners)notify()
  }
  clearMark=()=>{
    if(!this.mark)return
    clearTimeout(this.timer)
    this.timer=undefined
    this.publish(null)
  }
  // Stop the timer and detach the preview when the chart unmounts.
  suspend(){
    clearTimeout(this.timer)
    this.timer=undefined
    this.owner=undefined
    if(this.mark?.muted)this.mark={...this.mark,muted:false}
  }
  check=()=>{
    if(!this.mark)return
    const left=this.mark.until-performance.now()
    if(left<=0||left>inspectionLifetime)this.clearMark()
    else{
      clearTimeout(this.timer)
      this.timer=setTimeout(this.check,Math.ceil(left))
    }
  }
  pin(plot:string,tick:number){
    if(!Number.isFinite(tick))return
    this.releasePreview()
    this.publish({plot,tick,until:performance.now()+inspectionLifetime,muted:false})
    this.check()
  }
  private mute(value:boolean){
    if(this.mark&&this.mark.muted!==value)this.publish({...this.mark,muted:value})
  }
  private releasePreview(){
    const previous=this.owner
    this.owner=undefined
    previous?.(null)
  }
  clear=()=>{
    this.releasePreview()
    this.mute(false)
  }
  update(plot:string,target:Preview,index:number|null){
    if(index===null){
      if(this.owner===target)this.clear()
      return
    }
    if(this.owner!==target)this.releasePreview()
    if(this.mark?.plot===plot){
      this.mute(false)
      return
    }
    this.mute(true)
    this.owner=target
    target(index)
  }
  release(target:Preview){
    if(this.owner!==target)return
    this.owner=undefined
    this.mute(false)
  }
}
