import { Box, Braces, CodeXml, File, Folder, HardDrive, Server, Table2 } from 'lucide-react'

export function FileGlyph({ entry, size = 18 }: { entry: {kind:'dir'|'file'; name:string}; size?: number }) {
  if (entry.kind === 'dir') return <Folder className="fm-folder" size={size} />
  const ext = entry.name.slice(entry.name.lastIndexOf('.') + 1).toLowerCase()
  if (['safetensors', 'pt', 'bin', 'pth', 'ckpt', 'gguf', 'onnx'].includes(ext)) return <Box className="fm-model" size={size} />
  if (['csv', 'parquet', 'xlsx'].includes(ext)) return <Table2 className="fm-data" size={size} />
  if (['json', 'jsonl', 'yaml', 'yml'].includes(ext)) return <Braces className="fm-config" size={size} />
  if (['py', 'sh', 'js', 'ts'].includes(ext)) return <CodeXml className="fm-code" size={size} />
  return <File size={size} />
}

/** The extension remains visible when the stem needs to elide. */
export function FileName({ name, directory }: { name: string; directory?: boolean }) {
  const extension = directory ? -1 : name.lastIndexOf('.')
  const step = extension > 0 ? name.slice(0, extension).match(/[-_](\d{2,8})$/)?.[1] : undefined
  const split = extension - (step?.length || 0)
  return (
    <span className="fm-name" dir="ltr">
      <span>{split > 0 ? name.slice(0, split) : name}</span>
      {split > 0 && <span>{name.slice(split)}</span>}
    </span>
  )
}

export function HostGlyph({ local }: { local: boolean }) {
  return local ? <HardDrive size={17} /> : <Server size={17} />
}
