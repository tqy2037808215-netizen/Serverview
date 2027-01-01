import type { LinuxFrame, LiveGpu, LiveReading, Maybe } from './types'

// Pure decoding of two independently captured frames. The caller owns host
// identity and must discard the baseline on reconnect or a host change.
type Count = bigint | null
const maxCounter = (1n << 64n) - 1n
const lines = (input: string) => typeof input === 'string' ? input.split(/\r?\n/) : []

function counter(value: string | undefined): Count {
  if (!value || !/^\d{1,20}$/.test(value)) return null
  const n = BigInt(value)
  return n <= maxCounter ? n : null
}

function decimal(text: string, min = 0, max = Number.MAX_SAFE_INTEGER): Maybe {
  if (!/^-?(?:\d+|\d*\.\d+)$/.test(text)) return null
  const n = Number(text)
  return n >= min && n <= max ? n : null
}

/** nvidia-smi emits single-line CSV. A quoted model may contain commas or
 * doubled quotes. Never shift subsequent columns to repair a malformed row. */
function gpuFields(row: string) {
  const fields: string[] = []
  let i = 0
  while (fields.length < 8) {
    while (row[i] === ' ' || row[i] === '\t') i++
    let value = ''
    if (row[i] === '"') {
      i++
      while (i < row.length) {
        if (row[i] === '"') {
          if (row[i + 1] !== '"') break
          i++
        }
        value += row[i++]
      }
      if (row[i++] !== '"') return null
      while (row[i] === ' ' || row[i] === '\t') i++
    } else {
      const start = i
      while (i < row.length && row[i] !== ',') i++
      value = row.slice(start, i)
      if (value.includes('"')) return null
    }
    fields.push(value.trim())
    if (i === row.length) return fields.length === 8 ? fields : null
    if (row[i++] !== ',') return null
  }
  return null
}

function parseGpus(text: string): Pick<LiveReading, 'gpus' | 'gpuIssue'> {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (!raw) return { gpus: [], gpuIssue: '未返回 GPU 数据' }
  if (raw === '__SV_GPU_MISSING__') return { gpus: [], gpuIssue: '未找到 nvidia-smi' }
  if (raw === '__SV_GPU_FAILED__') return { gpus: [], gpuIssue: 'GPU 采集失败，请检查驱动或访问权限' }
  const byIndex = new Map<number, LiveGpu | null>()
  let malformed = false
  for (const line of lines(raw)) {
    if (!line.trim()) continue
    const values = line.length <= 4096 ? gpuFields(line) : null
    if (!values || !/^\d{1,5}$/.test(values[0])) { malformed = true; continue }
    const index = Number(values[0])
    if (index>65535) { malformed=true; continue }
    if (byIndex.has(index)) {
      // A repeated index cannot be assigned unambiguously to a physical card.
      byIndex.set(index, null)
      malformed = true
      continue
    }
    const label = values[1]
    const unavailable = !label || /^(?:\[?(?:n\/?a|not supported|unknown|not available)\]?)$/i.test(label)
      || /[\p{C}\u2028\u2029]/u.test(label) || label.length > 160
    const totalMiB = decimal(values[4], 1)
    const usedMiB = decimal(values[3])
    byIndex.set(index, {
      index,
      name: unavailable ? 'GPU ' + index : label,
      util: decimal(values[2], 0, 100),
      usedMiB: usedMiB !== null && totalMiB !== null && usedMiB > totalMiB ? null : usedMiB,
      totalMiB,
      // Use the same nonnegative sensor range as the Windows collector.
      // An invalid value must not appear as a zero on the temperature plot.
      temp: decimal(values[5], 0, 255),
      power: decimal(values[6]),
      limit: decimal(values[7], Number.MIN_VALUE),
    })
  }
  const gpus = [...byIndex.values()].filter((gpu): gpu is LiveGpu => gpu !== null).sort((a, b) => a.index - b.index)
  // Never forward arbitrary tool output or diagnostics into the UI.
  let gpuIssue: string | null = null
  if (/__SV_GPU_DENIED__|insufficient permissions|permission denied|not permitted/i.test(raw)) gpuIssue = 'GPU 访问权限不足'
  else if (!gpus.length) gpuIssue = '未获得可解析的 GPU 数据'
  else if (malformed) gpuIssue = '部分 GPU 记录不完整或卡号重复'
  return { gpus, gpuIssue }
}

function memory(text: string) {
  const values = new Map<string, Count>()
  for (const line of lines(text)) {
    const match = /^\s*(MemTotal|MemAvailable):\s*(\d+)\s+kB\s*$/.exec(line)
    if (match) values.set(match[1], values.has(match[1]) ? null : counter(match[2]))
  }
  const total = values.get('MemTotal')
  const available = values.get('MemAvailable')
  // MemFree alone would count reclaimable cache as used. Do not substitute it.
  return {
    memTotalMiB: total ? Number(total) / 1024 : null,
    memUsedMiB: total && available != null && available <= total ? Number(total - available) / 1024 : null,
  }
}

type Ticks = bigint[] | null
function cpuCounters(text: string) {
  const cpus = new Map<number, Ticks>()
  let boot: Count = null
  let length = 0
  for (const raw of lines(text)) {
    const row = raw.trim()
    const bootLine = /^btime\s+(\d+)$/.exec(row)
    if (bootLine) { boot = counter(bootLine[1]); continue }
    const match = /^cpu(\d*)\s+(.+)$/.exec(row)
    if (!match) continue
    const id = match[1] ? Number(match[1]) : -1
    if (id > 8191) continue // Bound sparse arrays even for damaged input.
    length = Math.max(length, id + 1)
    // guest and guest_nice are already part of user and nice.
    const fields = match[2].split(/\s+/, 8).map(counter)
    const valid = fields.length >= 4 && fields.every((n): n is bigint => n !== null)
    cpus.set(id, valid && !cpus.has(id) ? fields : null)
  }
  return { cpus, boot:boot?.toString()??null, length }
}

function usage(now?: Ticks, before?: Ticks): Maybe {
  if (!now || !before || now.length !== before.length) return null
  let busy = 0n, total = 0n
  for (let i = 0; i < now.length; i++) {
    const delta = now[i] - before[i]
    if (delta < 0n) return null
    total += delta
    if (i !== 3 && i !== 4) busy += delta // idle and iowait
  }
  return total > 0n ? Number(busy * 100n) / Number(total) : null
}

type Pair = { key: string; first: Count; second: Count }
type Devices = Map<string, Pair>

function register(devices: Devices, name: string, values: Pair) {
  devices.set(name, devices.has(name) ? { key: values.key, first: null, second: null } : values)
}

// These proc files provide no topology graph. Count conventional whole disks
// and leaf interfaces, excluding aliases, partitions and stacked virtual layers.
const wholeDisk = /^(?:(?:sd|hd|vd|xvd|dasd)[a-z]+|nvme\d+n\d+|mmcblk\d+|pmem\d+|cciss\/c\d+d\d+)$/
const leafInterface = /^(?:(?:eth|em|usb|wlan|wwan)\d+|(?:en|wl|ww|ib)[a-z0-9_-]+|p\d+p\d+)$/

function diskCounters(text: string) {
  const devices: Devices = new Map()
  for (const raw of lines(text)) {
    const f = raw.trim().split(/\s+/, 10)
    const name = f[2]
    if (!name || !wholeDisk.test(name) || counter(f[0]) === null || counter(f[1]) === null) continue
    register(devices, name, { key: f[0] + ':' + f[1], first: counter(f[5]), second: counter(f[9]) })
  }
  return devices
}

function networkCounters(text: string) {
  const devices: Devices = new Map()
  for (const line of lines(text)) {
    const at = line.indexOf(':')
    if (at < 1) continue
    const name = line.slice(0, at).trim()
    if (!leafInterface.test(name) || name.length > 15) continue
    const f = line.slice(at + 1).trim().split(/\s+/, 9)
    register(devices, name, { key: name, first: counter(f[0]), second: counter(f[8]) })
  }
  return devices
}

const deviceOrder = new Intl.Collator('en', { numeric:true })
function rates(now: Devices, before: Devices, ms: number, scale: number) {
  function perSecond(value: Count, prior?: Count) {
    if (ms <= 0 || value === null || prior == null || value < prior) return null
    // Subtract as integers before converting, including counters above 2^53.
    return Number(value - prior) * scale * 1000 / ms
  }
  const rows = [...now.entries()].sort(([a], [b]) => deviceOrder.compare(a,b))
    .map(([name, pair]) => {
      const previous = before.get(name)
      const baseline = previous?.key === pair.key ? previous : undefined
      return {
        name,
        first: perSecond(pair.first, baseline?.first),
        second: perSecond(pair.second, baseline?.second),
      }
    })
  function sum(key: 'first' | 'second') {
    // Never present a partial aggregate when a device appeared or vanished.
    if (!rows.length || now.size !== before.size) return null
    let total = 0
    for (const row of rows) {
      const value = row[key]
      if (value === null) return null
      total += value
    }
    return total
  }
  return { rows, first: sum('first'), second: sum('second') }
}

/** A feed keeps just its last decoded counters. Never retain raw proc text,
 * names of processes, mount paths or capabilities as the rate baseline. */
export type LinuxBaseline = {
  at:number
  cpu:ReturnType<typeof cpuCounters>
  disks:Devices
  network:Devices
  processes?:never
  mounts?:never
  device?:never
  mountStatus?:never
}
function counters(frame:LinuxFrame):LinuxBaseline {
  return {at:frame.at,cpu:cpuCounters(frame.stat),disks:diskCounters(frame.diskstats),network:networkCounters(frame.net)}
}
const noDevices:Devices = new Map()

export function readLinux(current:LinuxFrame,previous?:LinuxBaseline) {
  if (!Number.isSafeInteger(current.at) || current.at < 0) throw new Error('采样时刻无效')
  const denied:NonNullable<LiveReading['denied']>=[]
  for(const [field,resource] of [['stat','cpu'],['meminfo','mem'],['diskstats','disk'],['net','network']] as const){
    if(typeof current[field]==='string'&&current[field].trim()==='__SV_NO_ACCESS__')denied.push(resource)
  }
  const next = counters(current)
  const now = next.cpu
  const count = now.cpus.size - Number(now.cpus.has(-1))
  const coreIds = count<now.length ? [...now.cpus.keys()].filter(n=>n>=0).sort((a,b)=>a-b) : undefined
  const last = previous?.cpu
  const restarted = now.boot !== null && last?.boot != null && now.boot !== last.boot
  const baseline = previous && Number.isSafeInteger(previous.at) && previous.at >= 0 && current.at > previous.at
    && !restarted ? previous : undefined
  const elapsed = baseline ? current.at - baseline.at : 0
  const percent = (index: number) => baseline ? usage(now.cpus.get(index), last?.cpus.get(index)) : null
  // Linux diskstats always reports sectors in 512-byte accounting units.
  const io = rates(next.disks, baseline?.disks??noDevices, elapsed, 512)
  const net = rates(next.network, baseline?.network??noDevices, elapsed, 1)
  const cores = Array<Maybe>(now.length).fill(null)
  if (baseline) {
    if (coreIds) for (const id of coreIds) cores[id]=percent(id)
    else for(let id=0;id<now.length;id++) cores[id]=percent(id)
  }
  const point:LiveReading = {
    at: current.at,
    ...(denied.length?{denied}:{}),
    ...parseGpus(current.gpu),
    ...memory(current.meminfo),
    processes:current.processes,
    mounts:current.mounts,
    mountStatus:current.mountStatus,
    device:current.device,
    cpu: percent(-1),
    cores,
    ...(coreIds?{coreIds}:{}),
    readBps: io.first, writeBps: io.second,
    rxBps: net.first, txBps: net.second,
    disks: io.rows.map(({ name, first, second }) => ({ name, readBps: first, writeBps: second })),
    interfaces: net.rows.map(({ name, first, second }) => ({ name, rxBps: first, txBps: second })),
  }
  return {point,previous:next}
}
