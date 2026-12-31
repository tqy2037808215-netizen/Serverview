import { createElement, useEffect, useRef, useState, type ReactNode } from 'react'
import { Box, File, Image as ImageIcon } from 'lucide-react'
import type { ViewerFile } from './types'
import { displaySize, MAX_FORMAT_CHARS, parseTable, prettyJson, weight, type TextMode } from './content'
import { MAX_IMAGE_BYTES, MAX_PIXELS, safeRaster } from './image'

export function modified(stamp: number) {
  const d = new Date(stamp)
  if (!Number.isFinite(d.getTime())) return '未知'
  const two = (n: number) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()) + ' ' +
    two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds())
}

export const nameOnly = (file: ViewerFile) => file.source === 'device' && !/[\\/]/.test(file.path)

export function Details({ file }: { file: ViewerFile }) {
  return <dl className="fv-details">
    <div><dt>主机</dt><dd>{file.displayHost ?? file.host}</dd></div>
    <div><dt>{nameOnly(file) ? '文件名' : '完整路径'}</dt><dd className="fv-file-path">{file.path}
      {nameOnly(file) && <small>浏览器未提供完整路径</small>}</dd></div>
    <div><dt>大小</dt><dd>{displaySize(file.bytes)}{file.bytes >= 1024 && '（' + file.bytes.toLocaleString('zh-CN') + ' 字节）'}</dd></div>
    <div><dt>修改时间</dt><dd>{modified(file.mtime)}</dd></div>
    {file.encoding && <div><dt>编码</dt><dd>{file.encoding}</dd></div>}
  </dl>
}

function Metadata({ file, issue }: { file: ViewerFile; issue?: string }) {
  const Icon = weight(file.name) ? Box : file.imageUrl ? ImageIcon : File
  return <div className="fv-binary">
    <div className="fv-binary-icon"><Icon size={30} /></div>
    <h3>{weight(file.name) ? '模型权重' : '文件信息'} · 只读</h3>
    <p>{issue || file.readOnlyReason || file.detail || '此文件无法作为文本打开。'}</p>
    {(issue || file.readOnlyReason) && file.detail && <p>{file.detail}</p>}
    <Details file={file} />
  </div>
}

export function Media({ file, issue }: { file: ViewerFile; issue?: string }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const url = !weight(file.name) && file.bytes <= MAX_IMAGE_BYTES ? file.imageUrl : undefined
  const [result, setResult] = useState<'waiting' | 'failed' | string>('waiting')
  useEffect(() => {
    if (!url) return
    const el = canvas.current
    if (!el) return
    let current = true
    async function paint(surface: HTMLCanvasElement, src: string) {
      try {
        const image = safeRaster(src)
        if (!image || typeof createImageBitmap !== 'function') throw new Error()
        const bitmap = await createImageBitmap(image.blob)
        try {
          if (!current) return
          if (bitmap.width * bitmap.height > MAX_PIXELS) throw new Error()
          const scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height))
          surface.width = Math.max(1, Math.round(bitmap.width * scale))
          surface.height = Math.max(1, Math.round(bitmap.height * scale))
          const context = surface.getContext('2d')
          if (!context) throw new Error()
          context.drawImage(bitmap, 0, 0, surface.width, surface.height)
          setResult(image.type.toUpperCase() + ' · ' + bitmap.width + ' × ' + bitmap.height +
            (image.type === 'gif' ? ' · 静态首帧' : ''))
        } finally { bitmap.close() }
      } catch { if (current) setResult('failed') }
    }
    void paint(el, url)
    return () => { current = false; el.width = 0; el.height = 0 }
  }, [url])
  if (!url) return <Metadata file={file} issue={issue || (file.imageUrl ? '图片超过 12 MiB，已跳过解码。' : undefined)} />
  if (result === 'failed') return <Metadata file={file} issue="图片格式、尺寸或内容不适合安全预览。" />
  return <figure className="fv-picture">
    <div><canvas ref={canvas} role="img" aria-label={file.name} hidden={result === 'waiting'} /></div>
    <figcaption>{result === 'waiting' ? '正在读取图片…' : result}</figcaption>
  </figure>
}

// A deliberately small Markdown subset. HTML, remote images and links stay
// ordinary text. No HTML parser, resource URL, event handler or external fetch.
function inline(text: string) {
  if (text.length > 4096) return text
  return text.split(/(\*\*[^*\n]+\*\*|\x60[^\x60\n]+\x60)/g).map((s, i) => {
    if (i % 2 === 0) return s
    return s.startsWith('**') ? <strong key={i}>{s.slice(2, -2)}</strong> : <code key={i}>{s.slice(1, -1)}</code>
  })
}

function markdown(text: string) {
  const lines = text.split('\n', 1501)
  if (lines.length > 1500) return null
  const nodes: ReactNode[] = []
  for (let i = 0; i < lines.length;) {
    const line = lines[i], key = i++
    if (!line.trim()) continue
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    const fence = /^\s*(\x60{3}|~~~)/.exec(line)
    if (fence) {
      const start = i
      while (i < lines.length && !lines[i].trimStart().startsWith(fence[1])) i++
      nodes.push(<pre key={key}>{lines.slice(start, i).join('\n')}</pre>)
      i++
    } else if (heading) nodes.push(createElement('h' + heading[1].length, { key }, inline(heading[2])))
    else if (/^\s*(?:[-+*]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\./.test(line)
      const pattern = ordered ? /^\s*\d+\.\s+/ : /^\s*[-+*]\s+/
      const items: ReactNode[] = []
      i--
      while (i < lines.length && pattern.test(lines[i])) {
        items.push(<li key={i}>{inline(lines[i].replace(pattern, ''))}</li>)
        i++
      }
      nodes.push(ordered ? <ol key={key}>{items}</ol> : <ul key={key}>{items}</ul>)
    } else if (/^>\s?/.test(line)) nodes.push(<blockquote key={key}>{inline(line.replace(/^>\s?/, ''))}</blockquote>)
    else if (/^---+$/.test(line)) nodes.push(<hr key={key} />)
    else nodes.push(<p key={key}>{inline(line)}</p>)
  }
  return nodes.length ? <article className="fv-markdown">{nodes}</article> : null
}

function jsonView(text: string) {
  const pretty = prettyJson(text)
  if (!pretty) return null
  const pieces = pretty.length <= 32000 ? pretty.split(/("(?:[^"\\]|\\.)*")/g) : [pretty]
  return <pre className="fv-json">{pieces.map((piece, i) => i % 2 === 0 ? piece :
    <span className={pieces[i + 1]?.startsWith(':') ? 'fv-json-key' : 'fv-json-value'} key={i}>{piece}</span>)}</pre>
}

function tableView(text: string, name: string) {
  const table = parseTable(text, /\.tsv$/i.test(name) ? '\t' : ',')
  if (!table) return null
  return <div className="fv-table-view">
    <div className="fv-table-scroll">
      <table aria-label="表格预览">
        <thead><tr><th aria-label="行号">#</th>{table.rows[0].map((s, i) => <th scope="col" key={i}>{s}</th>)}</tr></thead>
        <tbody>{table.rows.slice(1).map((row, i) => <tr key={i}>
          <th scope="row">{i + 2}</th>{row.map((s, j) => <td key={j}>{s}</td>)}
        </tr>)}</tbody>
      </table>
    </div>
    <p>首行作为表头 · {table.cols} 列{table.truncated && ' · 仅显示前 250 行，查看原文可读取全部内容'}</p>
  </div>
}

export function formatPreview(mode: TextMode, text: string, name: string) {
  if (mode === 'source') return { view: null, issue: '' }
  if (text.length > MAX_FORMAT_CHARS) return { view: null, issue: '内容较长，已切换到原文。' }
  const view = mode === 'json' ? jsonView(text) : mode === 'csv' ? tableView(text, name) : markdown(text)
  return { view, issue: view || !text ? '' : '格式不完整或过于复杂，已显示原文。' }
}
