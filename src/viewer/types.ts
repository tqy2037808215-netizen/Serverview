/** Source-specific I/O stays outside FileViewer. revision is an opaque content token. */
export type ViewerFile = {
  id: string
  name: string
  path: string
  /** Full identity for write confirmation. Use displayHost for ordinary viewing. */
  host: string
  displayHost?: string
  source: 'device' | 'remote'
  bytes: number
  mtime: number
  revision: string
  text?: string
  imageUrl?: string
  detail?: string
  encoding?: 'UTF-8' | 'UTF-8 BOM' | 'UTF-16 LE' | 'UTF-16 BE'
  readOnlyReason?: string
}
export type FileViewerProps = {
  file: ViewerFile
  startEditing?: boolean
  onClose: () => void
  /** Input includes original newlines. No BOM character in text. Throw to reject; viewer keeps draft. */
  onSave?: (text:string, expected:ViewerFile) => Promise<ViewerFile>
  onReload?: () => Promise<ViewerFile>
  /** Recheck the current (possibly saved or reloaded) version before opening
   * a separate terminal confirmation. Reject to retain the viewer. */
  onInsert?: (expected: ViewerFile) => void | Promise<void>
  onDirtyChange?: (dirty:boolean) => void
  /** The original remote file can no longer be addressed. Keep the draft
   * independent from any newly selected host or reconnection. */
  unavailable?: string
  /** Optional explicit save-as when the source is not writable. */
  onSaveAs?: (text:string, expected:ViewerFile) => Promise<ViewerFile>
}
