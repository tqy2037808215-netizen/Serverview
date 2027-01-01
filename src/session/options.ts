import { createContext, useContext } from 'react'

export type DesktopOptions = {
  autoCheckUpdates: boolean
  trayOnMinimize: boolean
  trayOnClose: boolean
  trayActivity: boolean
  multiRefresh: boolean
  localOnStartup: boolean
  initialRange: 1 | 5 | 15 | 60
  collectDetails: boolean
  fileHints: boolean
  wrapText: boolean
  terminalFont: number
  cursorBlink: boolean
  scrollback: 1000 | 3000 | 5000 | 10000
}

export const desktopDefaults: DesktopOptions = {
  autoCheckUpdates: true,
  trayOnMinimize: false, trayOnClose: false, trayActivity: true,
  multiRefresh: false, localOnStartup: true, initialRange: 5, collectDetails: true,
  fileHints: true, wrapText: false,
  terminalFont: 15, cursorBlink: true, scrollback: 3000,
}

const storageKey = 'serverview.desktop.options.v1'
const legacyFont = 'serverview.terminal.font'

/** Only serialize the explicit, non-identifying settings. No paths, host
 * records, terminal contents or authentication material belong here. */
export function normalizeOptions(value: unknown): DesktopOptions {
  const obj = value && typeof value === 'object' ? value as Partial<DesktopOptions> : {}
  const {initialRange, terminalFont, scrollback} = obj
  return {
    autoCheckUpdates: obj.autoCheckUpdates !== false,
    trayOnMinimize: obj.trayOnMinimize === true,
    trayOnClose: obj.trayOnClose === true,
    trayActivity: obj.trayActivity !== false,
    multiRefresh: obj.multiRefresh === true,
    localOnStartup: obj.localOnStartup !== false,
    initialRange: initialRange===1 || initialRange===15 || initialRange===60 ? initialRange : 5,
    collectDetails: obj.collectDetails !== false,
    fileHints: obj.fileHints !== false,
    wrapText: obj.wrapText === true,
    terminalFont: typeof terminalFont === 'number' && Number.isInteger(terminalFont) &&
      terminalFont >= 11 && terminalFont <= 24 ? terminalFont : desktopDefaults.terminalFont,
    cursorBlink: obj.cursorBlink !== false,
    scrollback: scrollback===1000 || scrollback===5000 || scrollback===10000 ? scrollback : 3000,
  }
}

export function loadOptions(): DesktopOptions {
  try {
    const saved = localStorage.getItem(storageKey)
    if (saved !== null) return normalizeOptions(JSON.parse(saved))
    return normalizeOptions({terminalFont: Number(localStorage.getItem(legacyFont))})
  } catch { return desktopDefaults }
}

/** A second window may have saved different fields while this draft was
 * open. Retain its choices unless the user requested an explicit reset. */
export function mergeOptions(base: DesktopOptions, draft: DesktopOptions, latest: DesktopOptions) {
  const next = { ...latest }
  function merge<K extends keyof DesktopOptions>(key: K) {
    if (base[key] !== draft[key]) next[key] = draft[key]
  }
  for (const key of Object.keys(desktopDefaults) as (keyof DesktopOptions)[]) merge(key)
  return normalizeOptions(next)
}

export function persistOptions(value: DesktopOptions): boolean {
  const safe = normalizeOptions(value)
  try {
    // Older installs had no update preference. Only the opt-out needs a stored field.
    localStorage.setItem(storageKey, JSON.stringify({...safe,autoCheckUpdates:safe.autoCheckUpdates?undefined:false}))
    // Preserve the user's previous zoom preference in older windows, too.
    try {
      if (safe.terminalFont !== desktopDefaults.terminalFont || localStorage.getItem(legacyFont) !== null)
        localStorage.setItem(legacyFont, String(safe.terminalFont))
    } catch { /* new storage already succeeded */ }
    return true
  } catch { return false }
}

export const DesktopOptionsContext = createContext({
  options: desktopDefaults,
  setTerminalFont: (_size: number) => {},
})
export const useDesktopOptions = () => useContext(DesktopOptionsContext)
