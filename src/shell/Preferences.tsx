import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Moon, Monitor, Sun } from 'lucide-react'
import type { ToastFn } from '../types'

export type Preferences = { theme: 'light' | 'dark' | 'auto'; density: 'regular' | 'compact' }
const key = 'serverview.appearance.v1'
export const defaults: Preferences = { theme: 'light', density: 'regular' }

function restorePrefs(): Preferences {
  try {
    const prefs = JSON.parse(localStorage.getItem(key) || 'null')
    return {
      theme: prefs?.theme === 'dark' || prefs?.theme === 'auto' ? prefs.theme : defaults.theme,
      density: prefs?.density === 'compact' ? 'compact' : defaults.density,
    }
  } catch { return defaults }
}

export function usePreferences(toast: ToastFn) {
  const [saved, setSaved] = useState(restorePrefs)
  const unsaved = useRef(false)
  const [preview, setPreview] = useState<Preferences | null>(null)
  const [darkOS, setDarkOS] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches)
  const prefs = preview ?? saved
  const dark = prefs.theme === 'auto' ? darkOS : prefs.theme === 'dark'
  useEffect(() => {
    const query = matchMedia('(prefers-color-scheme: dark)')
    const update = () => setDarkOS(query.matches)
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    document.documentElement.dataset.density = prefs.density
  }, [dark, prefs.density])
  function save(value: Preferences, replaceAll=false) {
    const latest = unsaved.current ? saved : restorePrefs()
    const next: Preferences = {
      theme: replaceAll || value.theme !== saved.theme ? value.theme : latest.theme,
      density: replaceAll || value.density !== saved.density ? value.density : latest.density,
    }
    setSaved(next)
    setPreview(null)
    try { localStorage.setItem(key, JSON.stringify(next)); unsaved.current=false }
    catch { unsaved.current=true; toast('无法保存外观偏好，更改仅本次生效', 'info') }
  }
  return { prefs, dark, preview: setPreview, save }
}

export function AppearanceControls({ prefs, onPreview }: {
  prefs: Preferences
  onPreview: (value: Preferences) => void
}) {
  return <>
    <section>
      <h3 className="sv-label">主题</h3>
      <div className="sv-choice-row sv-themes">
        {([['light', Sun, '浅色'], ['dark', Moon, '深色'], ['auto', Monitor, '跟随系统']] as const).map(([theme, Icon, title]) =>
          <button key={theme} aria-pressed={prefs.theme === theme} className="btn" onClick={() => onPreview({ ...prefs, theme })}>
            <span className={'sv-theme-preview ' + theme}><span /><span /><span /></span>
            <span><Icon size={15} />{title}</span>
          </button>
        )}
      </div>
    </section>
    <section>
      <h3 className="sv-label">界面密度</h3>
      <div className="sv-choice-row">
        <button aria-pressed={prefs.density === 'regular'} className="btn" onClick={() => onPreview({ ...prefs, density: 'regular' })}>舒适</button>
        <button aria-pressed={prefs.density === 'compact'} className="btn" onClick={() => onPreview({ ...prefs, density: 'compact' })}>紧凑</button>
      </div>
    </section>
  </>
}
