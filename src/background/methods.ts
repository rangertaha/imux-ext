// The methods the browser answers on the mesh (`browser.*`), each with the
// least role a node needs to call it.

import browser from 'webextension-polyfill'
import type { Method, MethodHandler } from '../mesh/node.js'
import type { Role } from '../mesh/guard.js'
import type { Store } from '../scripts/store.js'
import type { ScriptHost } from '../scripts/host.js'
import type { Settings } from '../shared/settings.js'
import type { Streams } from './streams.js'
import type { ScriptInput } from '../scripts/model.js'

export interface MethodContext {
  store: Store
  host: ScriptHost
  streams: Streams
  settings: () => Settings
  version: string
  peerId: () => string
}

const MOST_TEXT = 1 << 20

function object(params: unknown): Record<string, unknown> {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) throw new Error('params: an object')
  return params as Record<string, unknown>
}

function text(params: Record<string, unknown>, key: string): string {
  const value = params[key]
  if (typeof value !== 'string' || value === '') throw new Error(`params.${key}: a string`)
  return value
}

function int(params: Record<string, unknown>, key: string): number | undefined {
  const value = params[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error(`params.${key}: an integer`)
  return value
}

export function methods(ctx: MethodContext): Map<string, Method> {
  const table = new Map<string, Method>()
  const add = (name: string, role: Role, handler: MethodHandler, gate?: () => string | null): void => {
    table.set(name, {
      role,
      handler: async (params, caller) => {
        const shut = gate?.()
        if (shut) throw new Error(shut)
        return handler(params, caller)
      },
    })
  }
  const editing = (): string | null => (ctx.settings().remoteEdit ? null : 'editing scripts from the mesh is off in this browser')
  const running = (): string | null => (ctx.settings().remoteRun ? null : 'running from the mesh is off in this browser')
  const reading = (): string | null => (ctx.settings().pageRead ? null : 'reading pages from the mesh is off in this browser')

  add('browser.info', 'viewer', async () => ({
    name: ctx.settings().name,
    peer: ctx.peerId(),
    version: ctx.version,
    userAgent: navigator.userAgent,
    scriptsAvailable: ctx.host.unavailable ?? true,
    remoteEdit: ctx.settings().remoteEdit,
    remoteRun: ctx.settings().remoteRun,
    pageRead: ctx.settings().pageRead,
  }))

  add('browser.methods', 'viewer', async () => [...table].map(([name, m]) => ({ name, role: m.role })))

  // Scripts.
  add('browser.script.list', 'viewer', async () =>
    (await ctx.store.list()).map(({ code: _code, ...rest }) => ({ ...rest, bytes: _code.length })),
  )
  add('browser.script.get', 'viewer', async (params) => {
    const id = text(object(params), 'id')
    const script = await ctx.store.get(id)
    if (!script) throw new Error(`no script ${id}`)
    return script
  })
  add('browser.script.versions', 'viewer', async (params) => ctx.store.versions(text(object(params), 'id')))
  add(
    'browser.script.put',
    'operator',
    async (params, caller) => {
      const p = object(params)
      const script = object(p['script']) as unknown as ScriptInput
      if (typeof script.name !== 'string') throw new Error('params.script.name: a string')
      return ctx.store.put(script, caller.name, int(p, 'version'))
    },
    editing,
  )
  add(
    'browser.script.delete',
    'operator',
    async (params, caller) => ({ deleted: await ctx.store.delete(text(object(params), 'id'), caller.name) }),
    editing,
  )
  add(
    'browser.script.run',
    'operator',
    async (params) => {
      const p = object(params)
      return ctx.host.run(text(p, 'id'), p['params'] ?? {}, int(p, 'tab'))
    },
    running,
  )
  add(
    'browser.script.test',
    'operator',
    async (params) => {
      const p = object(params)
      const tab = int(p, 'tab')
      if (tab === undefined) throw new Error('params.tab: the tab to test in')
      const kind = p['kind'] === 'emitter' ? 'emitter' : 'action'
      return ctx.host.test(text(p, 'code'), kind, tab, p['params'] ?? {})
    },
    // It runs code in a page: as much running as it is editing.
    () => editing() ?? running(),
  )
  add('browser.script.matching', 'viewer', async (params) =>
    ctx.host.matching(text(object(params), 'url')).map((s) => ({ id: s.id, name: s.name, kind: s.kind })),
  )

  // Streams emitters keep.
  add('browser.stream.list', 'viewer', async () => ctx.streams.list())
  add('browser.stream.read', 'viewer', async (params) => {
    const p = object(params)
    return ctx.streams.read(text(p, 'name'), int(p, 'since') ?? 0, int(p, 'limit') ?? 500)
  })

  // Tabs.
  add('browser.tabs', 'viewer', async () =>
    (await browser.tabs.query({})).map((t) => ({
      id: t.id,
      window: t.windowId,
      active: t.active,
      url: t.url,
      title: t.title,
      status: t.status,
    })),
  )
  add(
    'browser.open',
    'operator',
    async (params) => {
      const p = object(params)
      const url = text(p, 'url')
      if (!/^https?:\/\//.test(url)) throw new Error('only http and https URLs')
      const tab = await browser.tabs.create({ url, active: p['active'] !== false })
      return { id: tab.id }
    },
    running,
  )
  add(
    'browser.close',
    'operator',
    async (params) => {
      const id = int(object(params), 'tab')
      if (id === undefined) throw new Error('params.tab: a tab id')
      await browser.tabs.remove(id)
      return null
    },
    running,
  )
  add(
    'browser.focus',
    'operator',
    async (params) => {
      const id = int(object(params), 'tab')
      if (id === undefined) throw new Error('params.tab: a tab id')
      const tab = await browser.tabs.update(id, { active: true })
      if (tab.windowId !== undefined) await browser.windows.update(tab.windowId, { focused: true })
      return null
    },
    running,
  )
  add(
    'browser.read',
    'operator',
    async (params) => {
      const id = int(object(params), 'tab')
      if (id === undefined) throw new Error('params.tab: a tab id')
      const [result] = await browser.scripting.executeScript({
        target: { tabId: id },
        func: (most: number) => ({
          url: location.href,
          title: document.title,
          selection: String(getSelection() ?? ''),
          text: (document.body?.innerText ?? '').slice(0, most),
        }),
        args: [MOST_TEXT],
      })
      return result?.result ?? null
    },
    reading,
  )
  add(
    'browser.screenshot',
    'operator',
    async (params) => {
      const id = int(object(params), 'tab')
      if (id === undefined) throw new Error('params.tab: a tab id')
      const tab = await browser.tabs.get(id)
      if (!tab.active) throw new Error('only the tab shown in its window: focus it first')
      return { png: await browser.tabs.captureVisibleTab(tab.windowId, { format: 'png' }) }
    },
    reading,
  )
  return table
}
