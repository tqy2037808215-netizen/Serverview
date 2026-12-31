import type { ToastFn } from '../types'

/** One immutable SSH identity. Paths are relative to the authorized root and
 * always slash separated, starting with /. Display absolute paths using root.
 */
export type Side = 'remote'|'local'
export type LocalShell = 'powershell'|'cmd'
export type Peer = {
  id: string
  /** Present only on a locally created terminal, never on SSH identities. */
  shell?: LocalShell
  /** Stable presentation number within a window. Never an SSH identifier. */
  railIndex?: number
  /** Distinguish pre-existing label collisions without exposing an address. */
  showNumber?: boolean
  /** The alias now resolves to a different identity or has been removed. */
  previousAlias?: 'changed'|'same-label'
  name: string
  address: string
  user: string
  port: number
  home: string
  /** Set only after the server confirms absolute paths in its SFTP namespace. */
  fileRoot?: '/'
  connected: boolean
  /** Set only when the server can't start SFTP. Other SSH channels are independent. */
  fileError?: string
  fingerprint?:string
}
export type FileItem = {
  name: string
  kind: 'dir'|'file'|'link'
  bytes: number
  mtime: number
  revision: string
}
export type Directory = { path:string; entries:FileItem[]; skipped?:number; rootId?:string }
export type Content = FileItem & { path:string; data:string; partial:boolean }
type TransferRequest = {
  job:string; from:Side; path:string; to:string; revision:string
  localId?:string
  /** Empty if the target must not already exist. */
  replace:string
}
export type TransferProgress = {
  type:'progress'; host:string; job:string; done:number; total:number; speed:number
  state:'running'|'done'|'error'|'cancelled'; error?:string
}
export type PTYEvent =
  | {type:'output';host:string;session:string;data:string}
  | {type:'closed';host:string;session:string;error?:string}

export type FilesAPI = {
  onWindowState?(fn:(state:WindowState)=>void):()=>void
  /** shows the native directory chooser. A cancelled selection yields null */
  pickLocal():Promise<string|null>
  list(host:string,side:Side,path:string):Promise<Directory>
  version(host:string,side:Side,path:string,revision:string):Promise<FileItem>
  read(host:string,side:Side,path:string,revision:string):Promise<Content>
  save(host:string,side:Side,path:string,revision:string,data:string):Promise<FileItem>
  createDirectory(host:string,side:Side,path:string):Promise<void>
  move(host:string,side:Side,path:string,to:string,revision:string):Promise<void>
  /** files and empty directories only */
  remove(host:string,side:Side,path:string,revision:string):Promise<void>
  /** transfer one regular file to an absolute (root-relative) destination including name */
  transfer(host:string,request:TransferRequest):Promise<void>
  cancel(host:string,job:string):Promise<void>
  progress(fn:(event:TransferProgress)=>void):()=>void
}
export type WindowState = { readonly hidden:boolean; readonly generation:number }
export type PTYAPI = {
  getWindowState?():WindowState
  onWindowState?(fn:(state:WindowState)=>void):()=>void
  /** session is a unique new ID from crypto.randomUUID() */
  open(host:string,session:string,cols:number,rows:number,shell?:LocalShell):Promise<void>
  /** data = UTF-8 bytes encoded as standard base64 without line breaks */
  write(host:string,session:string,data:string):Promise<void>
  resize(host:string,session:string,cols:number,rows:number):Promise<void>
  close(host:string,session:string):Promise<void>
  events(fn:(event:PTYEvent)=>void):()=>void
}
type Common = {
  active:boolean
  host:Peer|null
  hosts:Peer[]
  /** One explicit host-menu action. Identity distinguishes repeated actions on the same host. */
  openRequest?:{hostId:string}
  toast:ToastFn
  onConnect:()=>void
}
export type RealFilesProps = Common & {
  api:FilesAPI
  onRetryFiles?:()=>void
  retryingFiles?:boolean
  /** local root display, null before authorization. pickLocal updates this in the parent */
  localRoot:string|null
  onOpenDevice:()=>void
  onEditorDirtyChange:(dirty:boolean)=>void
  onTransferCount:(count:number)=>void
  /** Only for SSH peer, never local. Absolute Linux path incl home. */
  onInsertPath:(host:string,path:string)=>void
}
export type RealTerminalProps = Omit<Common, 'hosts'> & {
  api:PTYAPI
  /** Host budget after subtracting sessions on other hosts. */
  maxSessions?:number
  onManage?:()=>void
  onSessionCount:(count:number)=>void
  onActiveSessionCount?:(count:number)=>void
}
export type TerminalController = {
  /** Opens your own confirmation dialog with session selector. Caller switches
   * to the terminal page just before calling. Do not execute or add newline. */
  confirmInsert(hostId:string,path:string):void
  focus():void
}
