import { hostLabel } from '../display'
import type { Content, FileItem, FilesAPI, Peer, Side } from '../types'
import type { ViewerFile } from '../../viewer/types'
import { MAX_TEXT_BYTES, weight } from '../../viewer/content'
import { MAX_IMAGE_BYTES } from '../../viewer/image'
import { decodeText, describeFile, encodeText, weightHeader } from '../../device/files'

export type Endpoint = {
  key: string
  verifiedPeer: string | null
  side: Side
  host: string
  title: string
  display: string
  label: string
  address: string
  account: string
  /** Physical base used to display a bridge path. */
  root: string
  /** Validated SFTP login directory. The local side starts at its selected root. */
  home: string
  homePath: string
  absoluteRemote: boolean
  ready: boolean
  opening: boolean
  fileError?: string
}

export function endpoint(side: Side, peer: Peer | null, localRoot: string | null): Endpoint {
  const local = side === 'local'
  const host = local ? '' : peer?.id || ''
  const home = local ? '' : peer?.home || ''
  const absoluteRemote = !!home && peer?.fileRoot === '/'
  const root = local ? localRoot || '' : absoluteRemote ? '/' : ''
  const homePath = absoluteRemote ? home : '/'
  const shortName = local ? '本机' : peer ? hostLabel(peer) : '远程主机'
  const address = peer && peer.address.includes(':') ? '[' + peer.address + ']' : peer?.address
  const location = local ? 'Windows' : peer ? peer.user + '@' + address + ':' + peer.port : ''
  const label = location ? shortName + ' · ' + location : shortName
  const display=local?label:peer?shortName+' · '+peer.user:shortName
  const invalidHome = !!home && (!absoluteRemote || home !== '/' && (!home.startsWith('/') ||
    home.slice(1).split('/').some(part => !part || part === '.' || part === '..' || invalid.test(part))))
  const fileError = !local && peer?.connected
    ? peer.fileError?.trim().slice(0, 400) || (invalidHome ? '服务器返回的主目录路径无效' : undefined)
    : undefined
  // The live ID pins every command. This second identity may only be used
  // when the user explicitly retries a stopped transfer on a new connection.
  const verifiedPeer = !local && peer?.fingerprint?.trim() && peer.user && peer.address && peer.port && root
    ? JSON.stringify([peer.user, peer.address, peer.port, peer.fingerprint, root, home, absoluteRemote]) : null
  return {
    side, host, root, home, homePath, absoluteRemote, title: shortName, display, label,
    address: location, account: local ? '' : peer?.user || '', verifiedPeer, key: JSON.stringify(local
      ? [side, root] : [side, host, root, home, absoluteRemote, peer?.address, peer?.port, peer?.user, peer?.fingerprint]),
    ready: !!root && (local || (!!peer?.connected && !fileError)),
    opening: !local && !!peer?.connected && !root && !fileError, fileError,
  }
}

export function fileKey(target: Endpoint, name: string) {
  if (target.side !== 'local') return name
  // Windows file keys use simple case mapping. JavaScript also expands
  // some characters to multiple letters. Such an expansion must not
  // identify a different existing target or change a root prefix length.
  const upper = name.toUpperCase()
  if (upper.length === name.length) return upper
  let result = ''
  for (const c of name) {
    const folded = c.toUpperCase()
    result += folded.length === c.length ? folded : c
  }
  return result
}
export const parentPath = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/'
export const childPath = (dir: string, name: string) => (dir === '/' ? '' : dir) + '/' + name
export function containsPath(target: Endpoint, parent: string, path: string) {
  const a = fileKey(target, parent)
  const b = fileKey(target, path)
  return a === '/' || b === a || b.startsWith(a + '/')
}

export function protectsHome(target: Endpoint, path: string) {
  return target.side === 'remote' && containsPath(target, path, target.homePath)
}

export const homeProtection = '不能移动、重命名或删除登录主目录及其上级目录'
export const metadata = (revision: string) => revision.split('~', 1)[0]
const exactRevision = (revision: string) => revision.indexOf('~') > 0 && !revision.endsWith('~')
export const errorText = (error: unknown) => error instanceof Error && error.message
  ? error.message.slice(0, 400) : '文件操作未完成，请重试'

export function absolute(target: Endpoint, path: string) {
  const base = target.root.replace(/[\\/]+$/, '')
  if (path === '/') return target.root
  return base + (target.side === 'local' ? path.replaceAll('/', '\\') : path)
}

const invalid = /[\\/\p{Cc}\p{Cs}\p{Cf}\p{Zl}\p{Zp}]/u
const pathBytes = new TextEncoder()

export function checkSegment(target: Endpoint, name: string, creating = false) {
  if (!name.trim() || name === '.' || name === '..' || invalid.test(name)) {
    throw new Error('名称为空、含路径分隔符或不可见字符')
  }
  if (creating && (name.trim() !== name || !/[^\s\p{M}]/u.test(name) || /[\p{Default_Ignorable_Code_Point}\u2800]/u.test(name))) {
    throw new Error('请使用可见名称，并去掉首尾空白')
  }
  const local = target.side === 'local'
  if (local && (/[<>:"|?*]|[ .]$/.test(name) ||
    /^(con|conin\$|conout\$|nul|aux|prn|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(name.split('.', 1)[0].replace(/ +$/, '')))) {
    throw new Error('名称不符合 Windows 文件命名规则')
  }
  if (/^\.serverview-[A-Za-z0-9_-]{24}\.part$/.test(name)) throw new Error('该名称保留给传输临时文件，请换一个名称')
  if ((local ? name.length : pathBytes.encode(name).length) > 255) throw new Error('项目名称过长')
}

/** ~ always resolves to the login directory (or the selected local folder).
 * An explicit root capability is required to browse above a remote home. */
export function parseInput(target: Endpoint, current: string, input: string) {
  if (!input || !target.ready) throw new Error('请输入有效的目录路径')
  const local = target.side === 'local'
  const normalize = (value: string) => local ? value.replaceAll('\\', '/') : value
  const root = normalize(target.root).replace(/\/+$/, '')
  let raw = normalize(input)
  let parts = current.split('/').filter(Boolean)
  if (raw === '~' || raw.startsWith('~/')) {
    parts = target.homePath.split('/').filter(Boolean)
    raw = raw.slice(1)
  } else if (raw.startsWith('/') || (local && /^[a-z]:/i.test(raw))) {
    const pathKey = fileKey(target, raw)
    const rootKey = fileKey(target, root)
    if (pathKey !== rootKey && !pathKey.startsWith(rootKey + '/')) {
      throw new Error(local ? '路径不在已选择的本机目录内' : '路径不在远程主目录内')
    }
    parts = []
    raw = raw.slice(root.length)
  }
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (!parts.length) throw new Error('不能越过已授权的根目录')
      parts.pop()
    } else {
      checkSegment(target, part)
      parts.push(part)
    }
  }
  return '/' + parts.join('/')
}

export function requireReady(target: Endpoint) {
  if (target.fileError) throw new Error('文件服务不可用，请重试')
  if (!target.ready) throw new Error('此目录不可用，请重新连接或选择目录')
}

export function requireItem(target: Endpoint, entry: FileItem) {
  requireReady(target)
  checkSegment(target, entry.name)
  if (!entry.revision) throw new Error('无法核对文件版本，请先刷新目录')
  if (entry.kind === 'link') throw new Error('已跳过符号链接，请打开目标所在的目录')
}

/** Pin complete bytes for small files. Local directories and large files
 * get a Windows identity proof so replacements cannot inherit approval. */
export async function exactItem(api: FilesAPI, target: Endpoint, path: string, entry: FileItem) {
  requireItem(target, entry)
  if (target.side === 'remote' && (entry.kind !== 'file' || entry.bytes > MAX_TEXT_BYTES)) return entry
  const checked = await api.version(target.host, target.side, path, entry.revision)
  if (checked.kind !== entry.kind || checked.name !== entry.name || checked.bytes !== entry.bytes ||
    metadata(checked.revision) !== metadata(entry.revision) || !exactRevision(checked.revision)) {
    throw new Error('文件版本已变化或无法核对，请刷新后重试')
  }
  return checked
}

const binary = /\.(?:bin|np[zy]|parquet|pkl|pickle|torch|db|sqlite|7z|t(?:ar|gz)|zip|gz|bz2|rar|xz|exe|dll|dylib|so|pdf|mp[34]|mkv|wav|docx?|xlsx?|pptx?|ttf|otf|woff2?|png|gif|jpe?g|webp)$/i

export function mayEdit(target: Endpoint, entry: FileItem) {
  return target.ready && entry.kind === 'file' && entry.bytes <= MAX_TEXT_BYTES &&
    !!entry.revision && !weight(entry.name) && !binary.test(entry.name)
}

function decode(data: string) {
  if (typeof data !== 'string' || data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) throw new Error('预览数据过大')
  let raw: string
  try { raw = atob(data) } catch { throw new Error('文件响应不完整，请重试') }
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  return bytes
}

function encode(bytes: Uint8Array) {
  const chunks: string[] = []
  const step = 3 * 8192
  for (let i = 0; i < bytes.length; i += step) chunks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + step))))
  return chunks.join('')
}

export async function asDocument(target: Endpoint, path: string, data: Content, revision: string): Promise<ViewerFile> {
  requireItem(target, data)
  if (data.path !== path || childPath(parentPath(path), data.name) !== path || data.kind !== 'file'
    || (revision && metadata(data.revision) !== metadata(revision))) throw new Error('文件或路径已变化，请刷新后重试')
  const bytes = decode(data.data)
  if (!Number.isSafeInteger(data.bytes) || data.bytes < bytes.length || (!data.partial && data.bytes !== bytes.length)) {
    throw new Error('文件大小与读取结果不符，请重新载入')
  }
  const id = JSON.stringify([target.key, path])
  const meta = {
    id, path: absolute(target, path), host: target.label, displayHost: target.display, name: data.name, bytes: data.bytes,
    revision: data.revision, mtime: data.mtime,
    source: target.side === 'remote' ? 'remote' as const : 'device' as const,
  }
  if (data.partial) {
    if (/\.safetensors$/i.test(data.name)) {
      return { ...meta, readOnlyReason: await weightHeader(new Blob([bytes]), data.bytes) }
    }
    if (/\.(png|gif|jpe?g|webp)$/i.test(data.name) && data.bytes > MAX_IMAGE_BYTES) {
      return { ...meta, readOnlyReason: '图片超过 12 MiB，仅显示文件属性。' }
    }
    const text = !binary.test(data.name) && !weight(data.name) && bytes.length
      ? decodeText(bytes, true) : null
    return text
      ? { ...meta, ...text, readOnlyReason: '仅预览文件开头，不能覆盖原文件。' }
      : { ...meta, readOnlyReason: '仅显示文件属性，未载入完整内容。' }
  }
  const info = await describeFile(new File([bytes], data.name, { lastModified: data.mtime }), id)
  const protection = !exactRevision(data.revision)
    ? '无法核对完整版本，暂时只允许预览。' : undefined
  return {
    ...info, ...meta,
    readOnlyReason: info.readOnlyReason || (info.text !== undefined ? protection : undefined),
  }
}

export async function saveDocument(api: FilesAPI, target: Endpoint, path: string, text: string, expected: ViewerFile) {
  requireReady(target)
  if (expected.id !== JSON.stringify([target.key, path]) || expected.path !== absolute(target, path)
    || !exactRevision(expected.revision) || expected.readOnlyReason || expected.text === undefined || weight(expected.name)) {
    throw new Error('文件不可写或目标已变化，请重新核对')
  }
  const bytes = encodeText(text, expected.encoding)
  const saved = await api.save(target.host, target.side, path, expected.revision, encode(bytes))
  if (saved.kind !== 'file' || saved.name !== expected.name || saved.bytes !== bytes.length || !exactRevision(saved.revision)) {
    throw new Error('未能确认保存结果，请重新载入核对')
  }
  return { file: { ...expected, text, bytes: saved.bytes, revision: saved.revision, mtime: saved.mtime }, saved }
}
