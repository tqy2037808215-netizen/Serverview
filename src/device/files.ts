import { checkWrite, MAX_TEXT_BYTES } from '../viewer/content'
import { MAX_IMAGE_BYTES } from '../viewer/image'
import type { ViewerFile } from '../viewer/types'

type Encoding = NonNullable<ViewerFile['encoding']>
type DeviceHandle = FileSystemFileHandle & {
  requestPermission?: (o:{mode:'readwrite'}) => Promise<PermissionState>
}
type Pickers = {
  showOpenFilePicker?: (options:{multiple:boolean})=>Promise<DeviceHandle[]>
  showSaveFilePicker?: (options:{suggestedName:string})=>Promise<DeviceHandle>
}
const pickers = globalThis as Pickers
const textPrefix = 96 * 1024
const largeBinary = /\.(?:safetensors|pth|pt|ckpt|bin|np[zy]|gguf|onnx|parquet|pkl|pickle|torch|db|sqlite|7z|t(?:ar|gz)|zip|gz|bz2|rar|xz|exe|dll|dylib|so|pdf|mp[34]|mkv|wav|docx?|xlsx?|pptx?|ttf|otf|woff2?)$/i
const visual = /\.(png|gif|jpe?g|webp)$/i
const controlBytes = /[\x00-\x07\x0e-\x1a\x1c-\x1f]/

export function decodeText(data: Uint8Array, partial = false): Pick<ViewerFile,'text'|'encoding'> | null {
  let encoding: Encoding = 'UTF-8'
  let start = 0
  if (data[0]===239 && data[1]===187 && data[2]===191) { encoding='UTF-8 BOM'; start=3 }
  else if (data[0]===255 && data[1]===254) { encoding='UTF-16 LE'; start=2 }
  else if (data[0]===254 && data[1]===255) { encoding='UTF-16 BE'; start=2 }
  try {
    const decoder = new TextDecoder(encoding==='UTF-16 LE'?'utf-16le':encoding==='UTF-16 BE'?'utf-16be':'utf-8', {fatal:true,ignoreBOM:true})
    const text = decoder.decode(data.subarray(start),{stream:partial})
    if (controlBytes.test(text)) return null
    return {text,encoding}
  } catch { return null }
}

export function encodeText(text:string, encoding:Encoding='UTF-8') {
  checkWrite(text, encoding)
  if (controlBytes.test(text)) throw new Error('存在不支持的控制字符，请清理后再保存。')
  if (encoding==='UTF-8' || encoding==='UTF-8 BOM') {
    const source = new TextEncoder().encode(text)
    if (encoding==='UTF-8') return source
    const full = new Uint8Array(source.length+3)
    full.set([239,187,191]);full.set(source,3)
    return full
  }
  const bytes = new Uint8Array(2 + text.length*2)
  const view = new DataView(bytes.buffer)
  const little = encoding==='UTF-16 LE'
  view.setUint16(0,0xfeff,little)
  for(let i=0;i<text.length;i++) view.setUint16(2+i*2,text.charCodeAt(i),little)
  return bytes
}

function tensorWidth(dtype:string) {
  if (/^(?:I|U|F)(?:8|16|32|64)$/.test(dtype)) return Number(dtype.slice(1))/8
  if (/^F8_E(?:4M3|4M3FN|5M2|8M0)$/.test(dtype) || dtype==='BOOL') return 1
  if (dtype==='BF16') return 2
  if (dtype==='C64') return 8
  if (dtype==='C128') return 16
  return null
}

export async function weightHeader(file: Blob, logicalSize=file.size): Promise<string> {
  const fallback='Safetensors · 未能验证文件头，仅显示文件属性'
  if(file.size < 10 || !Number.isSafeInteger(logicalSize) || logicalSize < file.size) return fallback
  const size=new DataView(await file.slice(0,8).arrayBuffer()).getBigUint64(0,true)
  if(size>1048576n || size+8n>BigInt(file.size) || size<2n)return fallback
  try {
    const len=Number(size)
    const header = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await file.slice(8,8+len).arrayBuffer()))
    if(!header || typeof header!=='object'||Array.isArray(header))return fallback
    let count=0
    const types = new Set<string>()
    const spans: [number,number][] = []
    for (const [name,row] of Object.entries(header)) {
      if (name==='__metadata__') {
        if (!row || typeof row!=='object'||Array.isArray(row)||Object.values(row).some(value=>typeof value!=='string')) return fallback
        continue
      }
      if (!row || typeof row!=='object'|| !('dtype' in row) || typeof row.dtype!=='string' || !/^[A-Z0-9_]{1,20}$/.test(row.dtype))return fallback
      if (!('shape' in row) || !Array.isArray(row.shape) || row.shape.some(n => !Number.isSafeInteger(n) || n < 0)) return fallback
      if (!('data_offsets' in row)|| !Array.isArray(row.data_offsets)||row.data_offsets.length!==2) return fallback
      const [a,b]=row.data_offsets
      if(!Number.isSafeInteger(a)||!Number.isSafeInteger(b)||a<0||b<a||b>logicalSize-len-8)return fallback
      const width=tensorWidth(row.dtype)
      if (width===null) return fallback
      const expected=row.shape.includes(0)?0:row.shape.reduce((n,dimension)=>n*dimension,width)
      if (!Number.isSafeInteger(expected)||expected!==b-a) return fallback
      spans.push([a,b])
      types.add(row.dtype)
      count++
    }
    let end=0
    for (const [a,b] of spans.sort(([a,b],[c,d])=>a-c||b-d)) {
      if(a!==end)return fallback
      end=b
    }
    if(end!==logicalSize-len-8)return fallback
    return 'Safetensors · '+count+' 个张量'+(types.size?' · '+[...types].slice(0,8).join(' / '):'')+' · 仅读取头部信息'
  } catch {return fallback}
}

async function raster(file:File,ext:string) {
  return new Promise<string>((resolve,reject)=>{
    const reader = new FileReader()
    reader.onload=()=>typeof reader.result==='string'?resolve(reader.result):reject(new Error('无法读取图片'))
    reader.onerror=()=>reject(new Error('读取图片时文件发生变化，请重试'))
    reader.onabort=()=>reject(new Error('读取图片被取消'))
    reader.readAsDataURL(file.slice(0,file.size,'image/'+(ext==='jpg'?'jpeg':ext)))
  })
}

export async function describeFile(file:File,id:string): Promise<ViewerFile> {
  const info:ViewerFile={
    id, name:file.name, host:'本机 · 实际文件', source:'device', path:file.name,
    bytes:file.size,mtime:file.lastModified,revision:id+'-'+file.lastModified+'-'+file.size,
  }
  const image = visual.exec(file.name)
  if (image) return file.size>MAX_IMAGE_BYTES ? {...info,detail:'图片超过 12 MiB，仅显示文件属性'} :
    {...info,imageUrl:await raster(file,image[1].toLowerCase())}
  if (largeBinary.test(file.name)) return {
    ...info,detail:/\.safetensors$/i.test(file.name)?await weightHeader(file):'二进制或专用格式 · 仅显示文件属性',
  }
  const partial = file.size>MAX_TEXT_BYTES
  const data = new Uint8Array(await file.slice(0,partial?textPrefix:file.size).arrayBuffer())
  const text = decodeText(data,partial)
  if(!text)return {...info,detail:'无法安全识别文本编码或内容为二进制，保留原文件'}
  return {...info,...text,readOnlyReason:partial?'文件超过 2 MiB，仅预览起始 96 KiB，禁止覆盖原文件。':undefined}
}

export function safeMessage(error:unknown) {
  if(error instanceof DOMException) {
    if(error.name==='NotFoundError')return '原文件已移走或删除，请另存副本。'
    if(error.name==='NotAllowedError'||error.name==='SecurityError')return '未取得文件权限，请重新选择或另存副本。'
    if(error.name==='QuotaExceededError')return '可用空间不足，请另存到其他位置。'
    if(error.name==='AbortError')return '操作已取消。'
    if(error.name==='NoModificationAllowedError')return '文件正被其他程序占用，请稍后重试。'
    return '文件操作失败，请检查访问权限和目标文件。'
  }
  return error instanceof Error ? error.message : '文件操作未完成'
}

function mismatch() { return new Error('磁盘上的文件已变化，已停止覆盖。请另存副本或重新加载后再编辑。') }
async function unchanged(handle:DeviceHandle, old:ViewerFile) {
  const next=await handle.getFile()
  if (next.name!==old.name || next.lastModified!==old.mtime || next.size!==old.bytes || next.size>MAX_TEXT_BYTES) throw mismatch()
  const actual=decodeText(new Uint8Array(await next.arrayBuffer()))
  if(!actual || actual.encoding!==old.encoding || actual.text!==old.text) throw mismatch()
}

/** Obtain an exclusive writer and re-check byte content before committing.
 * Only user-selected file handles are accepted, never a typed filesystem path.
 */
export async function saveDevice(handle: DeviceHandle, expected: ViewerFile, text:string) {
  if(expected.source!=='device'||expected.readOnlyReason||expected.text===undefined||handle.name!==expected.name)throw mismatch()
  const payload=encodeText(text,expected.encoding)
  if(handle.requestPermission && await handle.requestPermission({mode:'readwrite'})!=='granted')
    throw new Error('写入权限被拒绝，请检查权限或另存副本。')
  await unchanged(handle,expected)
  const stream=await handle.createWritable({keepExistingData:false,mode:'exclusive'} as FileSystemCreateWritableOptions)
  let committed=false
  try {
    await stream.write(payload)
    await unchanged(handle,expected)
    await stream.close()
    committed=true
    const saved=await describeFile(await handle.getFile(),expected.id)
    if(saved.text!==text||saved.encoding!==expected.encoding)throw new Error('写入后复核不一致，请重新加载并核对磁盘内容。')
    return saved
  } finally {
    if(!committed)await stream.abort().catch(()=>{})
  }
}

export type DeviceSession={ file:ViewerFile; handle?:DeviceHandle }
export const canPick = () => typeof pickers.showOpenFilePicker==='function'
export const canSaveAs = () => typeof pickers.showSaveFilePicker==='function'
export async function pickDevice(current:()=>boolean=()=>true) {
  if(!pickers.showOpenFilePicker)return null
  const handles = await pickers.showOpenFilePicker({multiple:false})
  const handle=handles[0]
  if(!handle||!current())return null
  const data=await handle.getFile()
  if(!current())return null
  return {handle,file:await describeFile(data,crypto.randomUUID())}
}

function checkCopySource(source:ViewerFile, expected:ViewerFile) {
  if(expected.source!==source.source||expected.path!==source.path||expected.host!==source.host||expected.id!==source.id||
    expected.revision!==source.revision||expected.name!==source.name||expected.encoding!==source.encoding||
    expected.text!==source.text||expected.bytes!==source.bytes||source.readOnlyReason||expected.readOnlyReason||
    expected.text===undefined||expected.bytes>MAX_TEXT_BYTES)throw mismatch()
}

export async function saveCopy(previous:DeviceSession, text:string, expected:ViewerFile):Promise<DeviceSession> {
  if(previous.file.source!=='device')throw mismatch()
  checkCopySource(previous.file,expected)
  return writeCopy(text,expected,previous.handle)
}

/** A remote draft can only create a user-selected local copy. It never
 * reuses a directory grant, opens a remote connection or accepts a path. */
export async function saveRemoteCopy(source:ViewerFile, text:string, expected:ViewerFile):Promise<DeviceSession> {
  if(source.source!=='remote'||!source.encoding||!/^.+~.+$/.test(source.revision))throw mismatch()
  checkCopySource(source,expected)
  return writeCopy(text,expected)
}

async function writeCopy(text:string, expected:ViewerFile, original?:DeviceHandle):Promise<DeviceSession> {
  const payload=encodeText(text,expected.encoding)
  if(!pickers.showSaveFilePicker) throw new Error('当前窗口不支持另存，请使用 Edge 或 Chrome 打开。')
  const copyName=expected.name.replace(/(\.[^.]*)?$/, '-副本$1')
  const suggestedName=copyName.length>255 || /[<>:"/\\|?*\p{Cc}\p{Cf}]|[ .]$/u.test(copyName) ? '草稿副本.txt' : copyName
  const out=await pickers.showSaveFilePicker({suggestedName})
  if(!out) throw new Error('未选择保存位置')
  if(original && await out.isSameEntry(original))throw new Error('请为副本选择其他文件名。')
  if(out.requestPermission && await out.requestPermission({mode:'readwrite'})!=='granted')
    throw new Error('未获得副本写入权限，请重新选择保存位置。')
  const target=await out.getFile()
  // A copy never silently replaces another file, even with a misleading extension.
  if(target.name!==out.name||target.size!==0 || visual.test(out.name)||largeBinary.test(out.name))
    throw new Error('请选择新的文本文件名，不能覆盖其他文件。')
  const base=await describeFile(target,crypto.randomUUID())
  const stream=await out.createWritable({keepExistingData:false, mode:'exclusive'} as FileSystemCreateWritableOptions)
  let completed=false
  try {
    await stream.write(payload)
    await unchanged(out,base)
    await stream.close()
    completed=true
    const file=await describeFile(await out.getFile(),base.id)
    if(file.name!==out.name||file.text!==text||file.encoding!==expected.encoding||file.bytes!==payload.byteLength)
      throw new Error('副本校验失败，请检查文件内容和编码。')
    return {file, handle:out}
  } finally { if(!completed)await stream.abort().catch(()=>{}) }
}
