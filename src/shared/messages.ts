// What passes between the background and the runtime in pages, and between
// the background and the extension's own pages.

import type { Destination, ScriptKind, Trigger } from '../scripts/model.js'

/** A script as a page gets it. */
export interface PageScript {
  id: string
  name: string
  kind: ScriptKind
  version: number
  triggers: Trigger[]
  code: string
}

export interface LogLine {
  level: 'log' | 'warn' | 'error'
  text: string
  atMs: number
}

/** Background → page runtime. */
export type ToPage =
  | { t: 'scripts'; scripts: PageScript[] }
  | { t: 'run'; runId: string; id: string; params: unknown; code?: string; kind?: ScriptKind }
  | { t: 'event'; name: string; data: unknown }

/** Page runtime → background. */
export type FromPage =
  | { t: 'hello'; href: string }
  /** The events its scripts listen for with `imux.on`. */
  | { t: 'listen'; names: string[] }
  | { t: 'result'; runId: string; ok: boolean; value?: unknown; error?: string; logs: LogLine[] }
  | { t: 'emit'; id: string; data: unknown; dest?: Destination; runId?: string; test?: boolean }
  | { t: 'log'; id: string; line: LogLine; runId?: string }

export const RUNTIME_PORT = 'imux-runtime'

/** The extension's pages → background (runtime.sendMessage). */
export type Ask =
  | { ask: 'scripts.list' }
  | { ask: 'scripts.get'; id: string }
  | { ask: 'scripts.put'; script: unknown; expected?: number }
  | { ask: 'scripts.delete'; id: string }
  | { ask: 'scripts.versions'; id: string }
  | { ask: 'scripts.run'; id: string; tabId?: number; params?: unknown }
  | { ask: 'scripts.test'; code: string; kind: ScriptKind; tabId: number; params?: unknown; id?: string }
  | { ask: 'scripts.matching'; url: string }
  | { ask: 'tabs.list' }
  | { ask: 'imux.status' }
  | { ask: 'imux.reconnect' }
  | { ask: 'imux.audit' }
  | { ask: 'imux.theme' }
  /** The terminal page's reads of the session: its panes, and a pane's screen. */
  | { ask: 'imux.read'; method: 'pane.list' | 'pane.read'; params: unknown }
  | { ask: 'userscripts.status' }
  | { ask: 'stream.read'; name: string; since?: number }

export type Answer<T = unknown> = { ok: true; value: T } | { ok: false; error: string }

/** Background → the extension's pages (runtime.sendMessage, unanswered). */
export type Tell =
  | { tell: 'scripts.changed' }
  | { tell: 'emitted'; id: string; data: unknown; runId?: string; atMs: number }
  | { tell: 'log'; id: string; line: LogLine; runId?: string }
  | { tell: 'imux.changed' }
  | { tell: 'imux.theme' }
