// The background: the script store, the runtime in pages, the FDC3 agent and
// the imux session (through imux's native host), joined up.
//
// Every listener is added here at the top, before anything is awaited: the
// browser wakes a sleeping background (Chrome's service worker, Firefox's
// event page) for an event and gives it only to listeners there by then.
// What they do waits for the parts to be ready.

import browser from 'webextension-polyfill'
import { Store } from '../scripts/store.js'
import { ScriptHost, type Emitted } from '../scripts/host.js'
import { ImuxSession, type Audit } from '../imux/session.js'
import { fromSession, named, type Theme } from '../shared/themes.js'
import { methods } from './methods.js'
import { Streams } from './streams.js'
import { DesktopAgent } from '../fdc3/agent.js'
import { isContext, type Context } from '../fdc3/protocol.js'
import { load, onChanged, type Settings } from '../shared/settings.js'
import { hasSiteAccess, userScripts } from '../shared/platform.js'
import { hold, type HeldPort } from '../shared/port.js'
import type { Answer, Ask, Tell } from '../shared/messages.js'
import { matches } from '../scripts/model.js'

const version = browser.runtime.getManifest().version
const RELAY_ID = 'imux-fdc3-relay'
const RECONNECT = 'imux-reconnect'

const tell = (message: Tell): void => {
  // No page open to hear it is fine.
  browser.runtime.sendMessage(message).catch(() => undefined)
}

interface Parts {
  host: ScriptHost
  agent: DesktopAgent
  imux: ImuxSession
  answer(ask: Ask): Promise<unknown>
  fdc3Hello(sender: browser.Runtime.MessageSender): Promise<boolean>
  settingsChanged(next: Settings): void
  publish(topic: string, data: unknown): void
  syncRelay(): Promise<void>
}

async function start(): Promise<Parts> {
  let settings: Settings = await load()
  const store = await Store.open()
  const host = new ScriptHost(store)
  const streams = new Streams()
  const audit: Audit[] = []

  const imux = new ImuxSession()
  imux.provide(
    methods({
      store,
      host,
      streams,
      settings: () => settings,
      version,
      session: () => ({ session: imux.status().session, service: imux.status().service }),
    }),
  )

  let scriptsCache = await store.list()
  const actionsFor = (intent: string) => scriptsCache.filter((s) => s.enabled && s.kind === 'action' && s.intents.includes(intent))

  const agent = new DesktopAgent({
    version,
    service: () => imux.service,
    call: (method, params) => imux.call(method, params),
    scriptIntents: () => [...new Set(scriptsCache.flatMap((s) => (s.kind === 'action' && s.enabled ? s.intents : [])))],
    scriptFor: (intent) => actionsFor(intent).map((s) => ({ id: s.id, name: s.name }))[0],
    runScript: (id, params) => host.run(id, params),
    heard: (context, channelId) => host.event(`fdc3:${context.type}`, { context, channel: channelId }),
  })
  const subscribe = (): void => imux.subscribe([...settings.topics, ...agent.topics(), 'session.theme', 'session.reload'])

  // The session's theme, for the pages: asked for once joined, and again when it changes.
  let sessionTheme: Theme | null = null
  const fetchTheme = async (): Promise<void> => {
    sessionTheme = await imux.call('session.theme', {}).then(fromSession, () => null)
    tell({ tell: 'imux.theme' })
  }
  const theme = (): Theme => (settings.theme ? named(settings.theme) : (sessionTheme ?? named('tron')))

  /** Publishes in the session; nothing when not joined to one. */
  const publish = (topic: string, data: unknown): void => {
    try {
      imux.publish(topic, data)
    } catch {
      // not joined: no one to tell
    }
  }

  store.onChange((change) => {
    void store.list().then((list) => {
      scriptsCache = list
      if (imux.status().state === 'on') void agent.syncScriptIntents().catch((err: Error) => console.warn("imux: scripts' intents:", err.message))
    })
    tell({ tell: 'scripts.changed' })
    const id = change.kind === 'put' ? change.script.id : change.id
    const by = change.kind === 'put' ? change.script.updatedBy : change.by
    publish(`${imux.service}.script.changed`, { id, kind: change.kind, by })
  })

  imux.onAudit((entry) => {
    audit.push(entry)
    if (audit.length > 500) audit.splice(0, audit.length - 500)
  })
  imux.onEvent((topic, data) => {
    // The event carries the colours; a reload may have changed them.
    if (topic === 'session.theme') {
      sessionTheme = fromSession(data) ?? sessionTheme
      tell({ tell: 'imux.theme' })
    } else if (topic === 'session.reload') void fetchTheme()
    if (topic.startsWith('fdc3.')) agent.fromSession(topic, data)
    else host.event(`imux:${topic}`, data)
  })
  imux.onState((status) => {
    tell({ tell: 'imux.changed' })
    if (status.state === 'on') {
      void agent.joined()
      void fetchTheme()
    }
  })

  host.onEmit((emitted: Emitted) => void route(emitted))
  host.onLog((id, line, runId) => tell({ tell: 'log', id, line, ...(runId ? { runId } : {}) }))

  async function route(e: Emitted): Promise<void> {
    tell({ tell: 'emitted', id: e.id, data: e.data, atMs: e.atMs, ...(e.runId ? { runId: e.runId } : {}) })
    // A test run's emits are shown, not sent.
    if (e.test) return
    const problems: string[] = []
    if (e.dest.fdc3Channel) {
      const context: Context = isContext(e.data) ? e.data : { type: e.dest.contextType ?? 'imux.data', data: e.data }
      await agent.fromScript(e.dest.fdc3Channel, context, e.id).catch((err: Error) => problems.push(err.message))
    }
    if (e.dest.topic) {
      try {
        imux.publish(e.dest.topic, { script: e.id, url: e.url, data: e.data })
      } catch (err) {
        problems.push((err as Error).message)
      }
    }
    if (e.dest.stream) streams.push(e.dest.stream, { atMs: e.atMs, script: e.id, url: e.url, data: e.data })
    for (const problem of problems) tell({ tell: 'log', id: e.id, line: { level: 'warn', text: `emit: ${problem}`, atMs: Date.now() } })
  }

  async function fdc3Hello(sender: browser.Runtime.MessageSender): Promise<boolean> {
    const url = sender.url ?? ''
    const tabId = sender.tab?.id
    if (tabId === undefined || !matches({ urls: settings.fdc3Sites }, url)) return false
    // The very document that asked (Chrome says which), not whatever the frame shows by now.
    const documentId = (sender as { documentId?: string }).documentId
    await browser.scripting.executeScript({
      target: documentId ? ({ tabId, documentIds: [documentId] } as never) : { tabId, frameIds: [sender.frameId ?? 0] },
      files: ['fdc3-page.js'],
      world: 'MAIN',
      injectImmediately: true,
    })
    return true
  }

  async function answer(ask: Ask): Promise<unknown> {
    switch (ask.ask) {
      case 'scripts.list':
        return store.list()
      case 'scripts.get':
        return store.get(ask.id)
      case 'scripts.put':
        return store.put(ask.script as never, 'local', ask.expected)
      case 'scripts.delete':
        return store.delete(ask.id, 'local')
      case 'scripts.versions':
        return store.versions(ask.id)
      case 'scripts.run':
        return host.run(ask.id, ask.params ?? {}, ask.tabId)
      case 'scripts.test':
        return host.test(ask.code, ask.kind, ask.tabId, ask.params ?? {}, ask.id ?? 'test')
      case 'scripts.matching':
        return host.matching(ask.url).map((s) => ({ id: s.id, name: s.name, kind: s.kind }))
      case 'tabs.list':
        return (await browser.tabs.query({})).map((t) => ({ id: t.id, url: t.url, title: t.title, active: t.active }))
      case 'imux.status':
        return imux.status()
      case 'imux.reconnect':
        imux.reconnect()
        return imux.status()
      case 'imux.audit':
        return [...audit].reverse()
      case 'imux.theme':
        return theme()
      case 'imux.read':
        // Asked by the terminal page (asks are answered for the extension's own
        // pages alone): only what it draws from, and while terminals are on.
        if (!settings.terminals) throw new Error('terminals are off in Options')
        if (ask.method !== 'pane.list' && ask.method !== 'pane.read') throw new Error(`not ${String(ask.method)}`)
        return imux.call(ask.method, ask.params)
      case 'userscripts.status': {
        const { why } = await userScripts()
        return { available: why === undefined, why: why ?? null }
      }
      case 'stream.read':
        return streams.read(ask.name, ask.since ?? 0)
    }
  }

  // The FDC3 relay is in pages only while some site is given FDC3 (and sites may be reached).
  async function syncRelay(): Promise<void> {
    const want = settings.fdc3Sites.length > 0 && (await hasSiteAccess())
    const have = (await browser.scripting.getRegisteredContentScripts({ ids: [RELAY_ID] })).length > 0
    if (want && !have) {
      await browser.scripting.registerContentScripts([
        { id: RELAY_ID, matches: ['<all_urls>'], js: ['fdc3-relay.js'], runAt: 'document_start', allFrames: true, persistAcrossSessions: true },
      ])
    } else if (!want && have) {
      await browser.scripting.unregisterContentScripts({ ids: [RELAY_ID] })
    }
  }

  await host.start()
  await syncRelay().catch((err: Error) => console.error('imux: the FDC3 relay:', err.message))
  // Started first: the FDC3 topics it subscribes to carry its name.
  imux.start(settings.session || null, settings.name)
  subscribe()

  return {
    host,
    agent,
    imux,
    answer,
    fdc3Hello,
    syncRelay,
    publish: (topic, data) => publish(`${imux.service}.${topic}`, data),
    settingsChanged(next) {
      settings = next
      tell({ tell: 'imux.theme' })
      void syncRelay().catch((err: Error) => console.error('imux: the FDC3 relay:', err.message))
      imux.start(settings.session || null, settings.name)
      subscribe()
    },
  }
}

const ready = start()
ready.catch((err: unknown) => console.error('imux: the background did not start', err))
const when = (act: (parts: Parts) => unknown): void => {
  ready.then(act).catch((err: unknown) => console.error('imux:', err))
}

const fromExtensionPage = (sender: browser.Runtime.MessageSender): boolean =>
  sender.id === browser.runtime.id && sender.url?.startsWith(browser.runtime.getURL('')) === true

// Asks from the extension's pages, and the FDC3 relay's hello.
browser.runtime.onMessage.addListener((raw: unknown, sender: browser.Runtime.MessageSender) => {
  if (typeof raw !== 'object' || raw === null) return undefined
  const message = raw as Ask | { fdc3: 'hello' }
  if ('fdc3' in message) return ready.then((p) => p.fdc3Hello(sender)).catch(() => false)
  if (!fromExtensionPage(sender) || !('ask' in message)) return undefined
  return ready
    .then((p) => p.answer(message))
    .then(
      (value): Answer => ({ ok: true, value }),
      (err: Error): Answer => ({ ok: false, error: err.message }),
    )
})

// FDC3 relays connect through onConnect; the runtime in pages through
// onUserScriptConnect (there once scripts may run: Firefox's comes with the
// userScripts permission, which may be given later).
browser.runtime.onConnect.addListener((port) => {
  const held = hold(port as unknown as HeldPort)
  when((p) => p.agent.connected(held))
})
let userScriptsHeard = false
function listenToUserScripts(): void {
  if (userScriptsHeard) return
  type Event = { addListener(listener: (port: HeldPort) => void): void }
  const g = globalThis as { browser?: { runtime?: { onUserScriptConnect?: Event } }; chrome?: { runtime?: { onUserScriptConnect?: Event } } }
  const event = g.browser?.runtime?.onUserScriptConnect ?? g.chrome?.runtime?.onUserScriptConnect
  if (!event) return
  event.addListener((port) => {
    const held = hold(port)
    when((p) => p.host.connected(held))
  })
  userScriptsHeard = true
}
listenToUserScripts()

// Browser events: for scripts' triggers, and published in the session as browser.NAME.tab.*.
browser.tabs.onActivated.addListener(({ tabId, windowId }) => when((p) => p.host.event('tabs.activated', { tabId, windowId })))
browser.tabs.onCreated.addListener((tab) =>
  when((p) => {
    p.host.event('tabs.created', { tabId: tab.id, url: tab.url })
    p.publish('tab.opened', { tab: tab.id, url: tab.url })
  }),
)
browser.tabs.onRemoved.addListener((tabId) =>
  when((p) => {
    p.host.event('tabs.removed', { tabId })
    p.publish('tab.closed', { tab: tabId })
  }),
)
browser.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.status !== 'complete') return
  when((p) => {
    p.host.event('tabs.loaded', { tabId, url: tab.url, title: tab.title })
    p.publish('tab.navigated', { tab: tabId, url: tab.url, title: tab.title })
  })
})
browser.windows.onFocusChanged.addListener((windowId) => when((p) => p.host.event('windows.focused', { windowId })))

// Settings change: the session follows.
onChanged((next) => when((p) => p.settingsChanged(next)))
const permissionsChanged = (): void => {
  listenToUserScripts()
  when((p) => p.host.refresh().then(() => p.syncRelay()))
}
browser.permissions.onAdded.addListener(permissionsChanged)
browser.permissions.onRemoved.addListener(permissionsChanged)

// A background put to sleep loses its connection: an alarm wakes it, and it comes back.
void browser.alarms.get(RECONNECT).then((alarm) => {
  if (!alarm) void browser.alarms.create(RECONNECT, { periodInMinutes: 1 })
})
browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT) when((p) => p.imux.reconnect())
})
