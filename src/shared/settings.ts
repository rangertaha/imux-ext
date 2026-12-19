// The extension's settings, in storage.local.

import browser from 'webextension-polyfill'
import { isFirefox } from './platform.js'

export interface Settings {
  /** The browser's name in the session: its service is `browser.NAME`. */
  name: string
  /** The imux session to join: empty for imux's default. */
  session: string
  /** Session topics heard, for scripts' `imux:TOPIC` triggers (exact, `prefix.*`). */
  topics: string[]
  /** Pages given `window.fdc3`: regular expressions of their URLs. */
  fdc3Sites: string[]
  /** Whether callers may change and delete scripts (an operator still needed). */
  remoteEdit: boolean
  /** Whether callers may run actions and open, close and read tabs. */
  remoteRun: boolean
  /** Whether `read` and `screenshot` answer at all. */
  pageRead: boolean
  /** The pages' theme: empty to follow the session's, else one of imux's by name. */
  theme: string
  /** Whether the extension's terminal page may show the session's panes and type into them. */
  terminals: boolean
}

export const DEFAULTS: Settings = {
  name: isFirefox ? 'firefox' : 'chrome',
  session: '',
  topics: [],
  fdc3Sites: [],
  remoteEdit: true,
  remoteRun: true,
  pageRead: false,
  theme: '',
  terminals: false,
}

export async function load(): Promise<Settings> {
  return known((await browser.storage.local.get('settings'))['settings'])
}

export async function save(settings: Settings): Promise<void> {
  await browser.storage.local.set({ settings })
}

export function onChanged(listener: (settings: Settings) => void): void {
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && 'settings' in changes) {
      listener(known(changes['settings']!.newValue))
    }
  })
}

/** What is stored, as settings: what this version knows of it, of the right type. */
function known(stored: unknown): Settings {
  const out: Settings = { ...DEFAULTS }
  if (typeof stored !== 'object' || stored === null) return out
  const from = stored as Record<string, unknown>
  for (const key of Object.keys(DEFAULTS) as (keyof Settings)[]) {
    const value = from[key]
    const want = DEFAULTS[key]
    if (Array.isArray(want) ? Array.isArray(value) && value.every((v) => typeof v === 'string') : typeof value === typeof want) {
      ;(out as unknown as Record<string, unknown>)[key] = value
    }
  }
  return out
}
