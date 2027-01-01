import type { Linked } from './Connect'
import type { HostProfile } from './HostBook'

// Compare what the user sees, without changing the literal name or SSH
// alias used to look up an identity. Whitespace collapses in the sidebar.
export const nameKey = (name: string) => name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()

// These markers are derived from a connection identity. A typed label
// must not be mistaken for an existing entry in a terminal or a menu.
export const hasDisplayMarker = (text: string) => /^(?:#\s*\d+\s*·)|·\s*旧连接$/u.test(nameKey(text))

export function nameIssue(text: string, limit = 40) {
  const name = text.trim()
  if (!name || [...name].length > limit || !/[^\s\p{M}]/u.test(name) ||
    /[\p{C}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u2800]/u.test(text)) {
    return '请填写 1–' + limit + ' 个字符的可见名称。'
  }
  return nameKey(name).replaceAll(' ', '') === '本机' ? '“本机”是保留名称，请换一个名称。' : ''
}

type Owner = { alias?: string; profileId?: string; peerId?: string }
export type NameRegistry = {
  catalog: { aliases: readonly string[]; labels: ReadonlyMap<string,string>; refs: ReadonlyMap<string,string> }
  saved: readonly HostProfile[]
  peers: readonly Linked[]
}

export function matchesAlias(peer: Linked, alias: string, refs: ReadonlyMap<string, string>) {
  return peer.alias === alias && (!peer.aliasRef || peer.aliasRef === refs.get(alias))
}

/** A repeated manual login can reclaim its own offline row, never a
 * profile, an alias, an active session or another account on that server. */
export function recentManual(peers: readonly Linked[], target: Pick<Linked,'name'|'address'|'user'|'port'>) {
  const key = nameKey(target.name)
  return peers.find(h => !h.connected && !h.alias && !h.profileId && h.address === target.address &&
    h.user === target.user && h.port === target.port && nameKey(h.name) === key)
}

export function nameConflict(name: string, {catalog, saved, peers}: NameRegistry, owner: Owner = {}) {
  if (hasDisplayMarker(name)) return '编号和“旧连接”标记由工作台自动显示，请只填写主机名称。'
  const key = nameKey(name)
  const used = (s: string) => nameKey(s) === key
  const alias = catalog.aliases.find(a => a !== owner.alias && (used(a) || used(catalog.labels.get(a) ?? a)))
  if (alias) return '该名称已用于其他主机或 SSH 别名，请换一个名称。'
  if (saved.some(h => h.id !== owner.profileId && used(h.name))) return '已有同名主机配置，请从主机列表连接或换一个名称。'
  if (peers.some(h => h.id !== owner.peerId &&
    !(owner.alias && matchesAlias(h, owner.alias, catalog.refs)) &&
    !(owner.profileId && (owner.profileId === h.profileId || owner.profileId === h.nextProfileId)) &&
    (used(h.name) || !!h.alias && h.alias !== owner.alias && used(h.alias)))) {
    return '该名称已用于其他主机，请换一个名称。'
  }
  return ''
}

export function suggestedName({ catalog, saved, peers }: NameRegistry, first: number) {
  const inUse = new Set([
    ...catalog.aliases, ...catalog.labels.values(), ...saved.map(h => h.name), ...peers.map(h => h.name),
  ].map(nameKey))
  let n = first
  let label: string
  do { label = '主机 ' + String(++n).padStart(2, '0') } while (inUse.has(nameKey(label)))
  return label
}

// Existing books, an edited SSH file, or a disconnected record can predate
// name validation. Distinguish their display without mutating saved labels.
export function distinguishHosts(rows: Linked[], names: readonly string[]) {
  const counts = new Map<string, number>()
  for (const name of [...names, ...rows.filter(h => h.previousAlias !== 'same-label').map(h => h.name)]) {
    const key = nameKey(name)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const duplicates = new Set([...counts].filter(([,count]) => count > 1).map(([key]) => key))
  const hosts = rows.map(h => duplicates.has(nameKey(h.name)) && h.previousAlias !== 'same-label'
    ? { ...h, showNumber: true } : h)
  return { duplicates, hosts }
}
