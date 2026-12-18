// The extension's settings, in storage.local.

import browser from 'webextension-polyfill'
import type { Role } from '../mesh/guard.js'

export interface NodeEntry {
  /** What imux calls it (`laptop`); the browser's audit log says it. */
  name: string
  /** Where to dial it, with its peer id: `/ip4/127.0.0.1/tcp/4002/ws/p2p/12D3KooW…`. */
  addr: string
  /** The most this node may do here when it calls the browser's methods. */
  role: Role
}

export interface Settings {
  /** The name this browser gives itself in events. */
  name: string
  nodes: NodeEntry[]
  /** Mesh topics taken in, for scripts' `mesh:` triggers. */
  topics: string[]
  /** Pages given `window.fdc3`: regular expressions of their URLs. */
  fdc3Sites: string[]
  /** Whether nodes may change and delete scripts (an operator still needed). */
  remoteEdit: boolean
  /** Whether nodes may run actions and open, close and read tabs. */
  remoteRun: boolean
  /** Whether `browser.read` and `browser.screenshot` answer at all. */
  pageRead: boolean
}

export const DEFAULTS: Settings = {
  name: 'browser',
  nodes: [],
  topics: [],
  fdc3Sites: [],
  remoteEdit: true,
  remoteRun: true,
  pageRead: false,
}

export async function load(): Promise<Settings> {
  const stored = (await browser.storage.local.get('settings'))['settings'] as Partial<Settings> | undefined
  return { ...DEFAULTS, ...stored }
}

export async function save(settings: Settings): Promise<void> {
  await browser.storage.local.set({ settings })
}

export function onChanged(listener: (settings: Settings) => void): void {
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && 'settings' in changes) {
      listener({ ...DEFAULTS, ...(changes['settings']!.newValue as Partial<Settings>) })
    }
  })
}
