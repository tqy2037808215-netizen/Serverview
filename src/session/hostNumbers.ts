import type { Linked } from './Connect'
import type { HostProfile } from './HostBook'

/** Display numbers belong to the window. They are never sent to the SSH
 * component or written to disk. A hidden or deleted entry can still have a
 * terminal tab or a transfer in the queue, so never recycle its number. */
export type HostNumbers = {next:number; byKey:ReadonlyMap<string,number>}
export const emptyNumbers:HostNumbers={next:0,byKey:new Map()}
const aliasKey=(alias:string)=>'a:'+alias.toLowerCase()
const profileKey=(id:string)=>'p:'+id
function key(h:Linked){
  return h.alias?aliasKey(h.alias):h.profileId?profileKey(h.profileId):undefined
}
export const aliasNumber=(numbers:HostNumbers,alias:string)=>numbers.byKey.get(aliasKey(alias))!
export const savedNumber=(numbers:HostNumbers,id:string)=>numbers.byKey.get(profileKey(id))!

export function moveAliasNumber(previous:HostNumbers,from:string,to:string):HostNumbers {
  const old=aliasKey(from),next=aliasKey(to),index=previous.byKey.get(old)
  if(old===next||index===undefined||previous.byKey.has(next))return previous
  const byKey=new Map(previous.byKey)
  byKey.delete(old)
  byKey.set(next,index)
  return {next:previous.next,byKey}
}

/** Reserve each visible configuration's number before it can be clicked.
 * Saving an already connected login adopts the number of that connection. */
export function reserveNumbers(previous:HostNumbers,aliases:string[],saved:HostProfile[],peers:Linked[],refs?:ReadonlyMap<string,string>):HostNumbers {
  const assigned=new Map<string,number>()
  const taken=new Set<number>()
  let next=previous.next
  for(const peer of peers){
    if(peer.railIndex===undefined)continue
    next=Math.max(next,peer.railIndex+1)
    taken.add(peer.railIndex)
    if(peer.alias && peer.aliasRef && refs && refs.get(peer.alias)!==peer.aliasRef)continue
    const id=key(peer)
    if(id&&!assigned.has(id))assigned.set(id,peer.railIndex)
  }
  const byKey=new Map<string,number>()
  let changed=false
  for(const id of [...aliases.map(aliasKey),...saved.map(s=>profileKey(s.id))]){
    if(byKey.has(id))continue
    const old=previous.byKey.get(id)
    const number=assigned.get(id)??(old!==undefined&&!taken.has(old)?old:next++)
    byKey.set(id,number)
    if(old!==number)changed=true
  }
  return changed||previous.next!==next||previous.byKey.size!==byKey.size?{next,byKey}:previous
}

export function loginNumber(numbers:HostNumbers,host:Linked,others:Linked[]){
  const id=key(host)
  const reserved=id?numbers.byKey.get(id):undefined
  // An alias may have changed destination since the previous SSH login.
  if(reserved!==undefined&&!others.some(h=>h.railIndex===reserved))return reserved
  return numbers.next
}
