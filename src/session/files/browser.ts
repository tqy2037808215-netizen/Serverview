import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Directory, FileItem, FilesAPI } from '../types'
import { absolute, checkSegment, childPath, errorText, fileKey, metadata, parentPath, type Endpoint } from './paths'

export const sortLabels = { name: '名称', bytes: '大小', mtime: '修改时间' }
export type Sort = keyof typeof sortLabels
type Position = { path: string; query: string; cursor: string }
type History = Position & { back: Position[]; forward: Position[]; sort: Sort; ascending: boolean }
type View = History & {
  key: string
  entries: FileItem[]
  skipped: number
  selected: string[]
  anchor: string
  loaded: boolean
  busy: boolean
  error: string
  failed?: { path: string; mode: Mode }
}
type Mode = 'open' | 'refresh' | 'reselect' | 'back' | 'forward'
type ReadRequest = {
  path: string
  mode: Mode
  select?: string
  recheck?: boolean
  sourceChanged?: boolean
}
const position = ({ path, query, cursor }: View) => ({ path, query, cursor })
const blank = (target: Endpoint, history?: History): View => ({
  key: target.key, path: target.homePath, query: '', cursor: '', anchor: '', selected: [], entries: [], skipped: 0, loaded: false,
  sort: 'name', ascending: true, back: [], forward: [], busy: false, error: '', ...history,
})
const withoutListing = (view: View): View => ({
  ...view, entries: [], skipped: 0, selected: [], anchor: '', cursor: '', loaded: false, busy: false, error: '', failed: undefined,
})

const compareNames = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' }).compare

function sortRows(entries: FileItem[], sort: Sort, ascending: boolean) {
  return entries.slice().sort((a, b) => {
    if ((a.kind === 'dir') !== (b.kind === 'dir')) return a.kind === 'dir' ? -1 : 1
    if (sort !== 'name' && a[sort] !== b[sort]) return ascending ? a[sort] - b[sort] : b[sort] - a[sort]
    // A Linux directory can contain distinct names that sort identically
    // under the locale (e.g. case variants). Don't inherit the server's
    // arbitrary listing order when it changes between refreshes.
    const byName = compareNames(a.name, b.name) || (a.name === b.name ? 0 : a.name < b.name ? -1 : 1)
    return sort === 'name' && !ascending ? -byName : byName
  })
}

export function checkedDirectory(target: Endpoint, path: string, directory: Directory) {
  if (!directory || directory.path !== path || !Array.isArray(directory.entries) ||
    (directory.rootId !== undefined && (typeof directory.rootId !== 'string' || !directory.rootId.trim())) ||
    (directory.skipped !== undefined && (!Number.isSafeInteger(directory.skipped) || directory.skipped < 0))) {
    throw new Error('返回的目录与请求不符，请重新刷新')
  }
  const seen = new Set<string>()
  for (const entry of directory.entries) {
    if (!entry || typeof entry.name !== 'string' || !['file', 'dir', 'link'].includes(entry.kind) ||
      !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || !Number.isSafeInteger(entry.mtime) ||
      typeof entry.revision !== 'string' || !entry.revision.trim()) {
      throw new Error('目录含无法识别的项目')
    }
    checkSegment(target,entry.name)
    const key = fileKey(target, entry.name)
    if (seen.has(key)) throw new Error('目录含有重名项目，无法安全选择')
    seen.add(key)
  }
  return directory.entries
}

export function useDirectory(api: FilesAPI, target: Endpoint, active: boolean) {
  const [view, render] = useState(() => blank(target))
  const latest = useRef(view)
  const version = useRef(0)
  const history = useRef(new Map<string, History>())
  const needed = useRef(true)
  const pendingRead = useRef<ReadRequest | null>(null)
  const update = useCallback((next: View) => {
    latest.current = next
    render(next)
  }, [])

  // Every asynchronous result is scoped to both the root identity and request
  // order. Navigating, changing peers or committing a save invalidates older reads.
  async function load(path: string, mode: Mode = 'open', select?: string, retain?: Pick<View,'error'|'failed'>) {
    if (!active || !target.ready || latest.current.key !== target.key) return
    const ticket = ++version.current
    const base = latest.current
    needed.current = false
    const request: ReadRequest = { path, mode, select, sourceChanged: pendingRead.current?.sourceChanged && path !== base.path }
    pendingRead.current = request
    update({ ...base, busy: true, error: '', failed: undefined })
    try {
      let result: Directory
      // A transfer can finish in the directory being opened while its
      // listing is on the wire. Coalesce commits without dropping this
      // navigation's history, cursor or the user's intended destination.
      do {
        request.recheck = false
        result = await api.list(target.host, target.side, path)
        if (ticket !== version.current) return
      } while (request.recheck)
      const entries = checkedDirectory(target, path, result)
      const next: View = { ...latest.current, entries, skipped: result.skipped ?? 0, busy: false, loaded: true, error: '', ...retain }
      if (path !== base.path) {
        const here = position(base)
        const to = mode === 'back' || mode === 'forward' ? base[mode].at(-1) : null
        next.path = path
        next.query = to?.query || ''
        next.cursor = to?.cursor || ''
        next.selected = []
        next.anchor = ''
        next.back = mode === 'back' ? base.back.slice(0, -1) : [...base.back.slice(-31), here]
        next.forward = mode === 'back' ? [...base.forward.slice(-31), here]
          : mode === 'forward' ? base.forward.slice(0, -1) : []
      } else if (latest.current.loaded) {
        // Only reuse the sort and selection after validating every entry.
        // Both the request identity and the directory path still match here.
        const previous = latest.current.entries
        const old = new Map<string, FileItem>()
        for (const entry of previous) old.set(entry.name, entry)
        function unchanged(entry: FileItem) {
          const item = old.get(entry.name)
          return item?.revision === entry.revision && item.kind === entry.kind &&
            item.bytes === entry.bytes && item.mtime === entry.mtime
        }
        if (entries.length === previous.length && entries.every(unchanged)) next.entries = previous
        else if (next.selected.length) {
          const kept = new Set<string>()
          for (const entry of entries) if (unchanged(entry)) kept.add(entry.name)
          next.selected = next.selected.filter(name => kept.has(name))
        }
      }
      const chosen = request.select
      if (chosen && entries.some(e => e.name === chosen)) {
        next.cursor = next.anchor = chosen
        next.selected = [chosen]
        next.query = ''
      }
      update(next)
    } catch (error) {
      if (ticket !== version.current) return
      // A new grant may refer to a replacement directory at the same path.
      // Its failed listing must never leave the previous grant actionable.
      const previous = mode === 'reselect' ? withoutListing(latest.current) : latest.current
      const prefix = path !== previous.path ? '无法打开 ' + absolute(target, path) + '。' : ''
      const issue = { error: prefix + errorText(error), failed: { path, mode } }
      if (request.sourceChanged && path !== previous.path) {
        // A failed navigation leaves the old listing visible. Refresh that
        // listing but keep the original destination's warning and retry.
        void load(previous.path, 'refresh', undefined, issue)
      } else update({ ...previous, busy: false, ...issue })
    } finally {
      if (ticket === version.current) pendingRead.current = null
    }
  }

  useLayoutEffect(() => {
    const previous = latest.current
    if (previous.key !== target.key || !target.ready) {
      version.current++
      pendingRead.current = null
      const cache = history.current
      if (target.side === 'remote' && previous.loaded) {
        cache.set(previous.key, {
          ...position(previous), sort: previous.sort, ascending: previous.ascending,
          back: previous.back, forward: previous.forward,
        })
        if (cache.size > 8) cache.delete(cache.keys().next().value!)
      }
      needed.current = true
      update(blank(target, cache.get(target.key)))
    } else if (!active && previous.busy) {
      // A response received off-page must not parse or replace the visible
      // directory. Reissue that navigation only when this page is opened.
      version.current++
      needed.current = true
      update({ ...previous, busy: false })
    }
    if (active && target.ready && needed.current) {
      const resume = pendingRead.current
      void load(resume?.path ?? latest.current.path, resume?.mode, resume?.select)
    }
  }, [target.key, target.ready, active])
  useLayoutEffect(() => () => { version.current++; needed.current = true }, [])

  // Filtering preserves order. A keystroke should never trigger another
  // locale-aware sort of the whole directory.
  const sorted = useMemo(() => sortRows(view.entries, view.sort, view.ascending), [view.entries, view.sort, view.ascending])
  const filtering = view.query !== ''
  const names = useMemo(() => filtering ? sorted.map(e => e.name.toLowerCase()) : null, [sorted, filtering])
  const rows = useMemo(() => {
    const term = view.query.toLowerCase()
    return names ? sorted.filter((_, index) => names[index].includes(term)) : sorted
  }, [sorted, view.query, names])
  const cursorIndex = useMemo(() => view.cursor ? rows.findIndex(e => e.name === view.cursor) : -1, [rows, view.cursor])
  const selected = useMemo(() => {
    if (!view.selected.length) return []
    if (view.selected.length === 1 && cursorIndex >= 0 && view.selected[0] === rows[cursorIndex].name) return [rows[cursorIndex]]
    const names = new Set(view.selected)
    return rows.filter(entry => names.has(entry.name))
  }, [view.selected, rows, cursorIndex])
  const current = cursorIndex >= 0 ? cursorIndex : selected.length ? rows.indexOf(selected[0]) : rows.length ? 0 : -1
  const cursor = rows[current]?.name || ''
  const usable = target.ready && view.key === target.key && !view.busy && view.loaded

  function select(names: string[], next = names[0] || cursor, anchor = next) {
    update({ ...latest.current, selected: names, cursor: next, anchor })
  }
  function choose(name: string, toggle = false, range = false) {
    const here = latest.current
    const anchor = here.anchor || cursor
    if (range) {
      const a = rows.findIndex(row => row.name === anchor)
      const b = rows.findIndex(row => row.name === name)
      if (a >= 0 && b >= 0) {
        const names = rows.slice(Math.min(a, b), Math.max(a, b) + 1).map(e => e.name)
        select(toggle ? [...new Set([...here.selected, ...names])] : names, name, anchor)
        return
      }
    }
    const all = toggle ? new Set(here.selected) : new Set<string>()
    if (all.has(name)) all.delete(name)
    else all.add(name)
    select([...all], name)
  }
  function sortBy(sort: Sort, ascending?: boolean) {
    update({ ...view, sort, ascending: ascending ?? (sort === view.sort ? !view.ascending : sort === 'name') })
  }
  function filter(query: string) {
    update({ ...latest.current, query, cursor: '', selected: [], anchor: '' })
  }
  function navigate(action: 'up' | 'back' | 'forward' | 'refresh' | 'home' | 'retry') {
    if (action === 'refresh') void load(view.path, 'refresh')
    else if (action === 'home') void load(target.homePath)
    else if (action === 'retry') {
      if (view.failed) void load(view.failed.path, view.failed.mode)
    }
    else if (action === 'up') {
      if (view.path !== '/') void load(parentPath(view.path))
    } else {
      const destination = view[action].at(-1)
      if (destination) void load(destination.path, action)
    }
  }
  function invalidate(key: string, path: string, select?: string) {
    if (latest.current.key !== key) return
    const pending = pendingRead.current
    if (pending?.path === path) {
      pending.recheck = true
      if (select) pending.select = select
      return
    }
    if (latest.current.path !== path) return
    if (pending) { pending.sourceChanged = true; return }
    if (!active) { needed.current = true; return }
    void load(path, 'refresh', select)
  }
  function reselect() {
    const previous = latest.current
    if (!target.ready || previous.key !== target.key) return
    if (active) { void load(previous.path, 'reselect'); return }
    version.current++
    pendingRead.current = null
    needed.current = true
    update(withoutListing(previous))
  }
  function replace(key: string, path: string, saved: FileItem) {
    const here = latest.current
    if (here.key !== key || childPath(here.path, saved.name) !== path) return
    // A transfer may already be refreshing this directory. Re-read its
    // listing after a save; cancelling it would hide the other new file.
    const pending = pendingRead.current
    if (pending?.path === here.path) pending.recheck = true
    const entries = here.entries.map(e => e.name === saved.name ? { ...saved, revision: metadata(saved.revision) } : e)
    update({ ...here, entries, selected: [saved.name], cursor: saved.name, anchor: saved.name })
  }
  function matches(key: string, path: string, entries: FileItem[]) {
    const current = latest.current
    if (current.key !== key || current.path !== path || current.busy) return false
    const versions = new Map(current.entries.map(entry => [entry.name, entry.revision]))
    return entries.every(entry => versions.get(entry.name) === metadata(entry.revision))
  }
  return {
    target, view, rows, selected, cursor, current, usable, load, select, choose, filter,
    navigate, invalidate, reselect, replace, matches, sortBy,
  }
}

export type Browser = ReturnType<typeof useDirectory>
