import { hasDisplayMarker, nameKey } from './hostNames'
import type { Peer } from './types'

// Navigation is often visible during screen sharing. Reserve full endpoint
// information for connection management and explicit target confirmations.
function quickLabel(name:string,index?:number,address?:string) {
  const value=nameKey(name)
  const number=index===undefined?'':String(index+1).padStart(2,'0')
  const dns=/^(?:[a-z\d-]+\.)+[a-z]{2,63}\.?$/i
  const networkName=/(?:\d{1,3}\.){3}\d{1,3}|\[[0-9a-f:%]+\]|(?:[a-f\d]{0,4}:){2,}|:\d{1,5}\s*$/i
  if(networkName.test(value)||dns.test(value)||
      (address&&(value===address.toLowerCase()||value.includes('@'+address.toLowerCase())))){
    return '远程主机'+(number?' '+number:'')
  }
  // An explicit name may already look exactly like a generated label.
  // Keep the given text and put the stable number first where it differs.
  const generated=/^远程主机\s*(\d+)$/.exec(value.normalize('NFKC'))
  if(number&&(hasDisplayMarker(name)||generated&&generated[1]!==number))return '#'+number+' · '+name
  return name
}

export function catalogLabel(name:string,index:number,duplicates:ReadonlySet<string>,address?:string){
  return hostLabel({name,address:address??'',railIndex:index,showNumber:duplicates.has(nameKey(name))})
}

/** Keep labels consistent when a terminal picker sorts the current host first. */
export function hostLabel(peer:Pick<Peer,'name'|'address'|'railIndex'|'previousAlias'|'showNumber'>,fallback?:number){
  const label=quickLabel(peer.name,peer.railIndex??fallback,peer.address)
  const old=peer.previousAlias==='same-label'
  const number=peer.railIndex??fallback
  const display=(peer.showNumber||old)&&number!==undefined&&label===peer.name
    ? '#'+String(number+1).padStart(2,'0')+' · '+label : label
  return old?display+' · 旧连接':display
}
