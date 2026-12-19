// The background's side of scripts: it keeps the runtime registered while
// any script is on, hands each page the scripts its URL matches, runs
// actions in tabs and carries what emitters send.

import browser from 'webextension-polyfill'
import { matches, type Destination, type Script, type ScriptKind } from './model.js'
import type { Store } from './store.js'
import { userScripts, type UserScriptsApi } from '../shared/platform.js'
import { RUNTIME_PORT, type FromPage, type LogLine, type PageScript, type ToPage } from '../shared/messages.js'

export interface RawPort {
  name: string
  sender?: { tab?: { id?: number }; frameId?: number; url?: string }
  postMessage(message: unknown): void
  onMessage: { addListener(listener: (message: unknown) => void): void }
  onDisconnect: { addListener(listener: () => void): void }
  disconnect(): void
}

interface Page {
  port: RawPort
  tabId: number
  frameId: number
  href: string
  top: boolean
  scripts: Set<string>
  /** Events its scripts listen for with `imux.on`. */
  listens: Set<string>
}

export interface RunResult {
  ok: boolean
  value?: unknown
  error?: string
  logs: LogLine[]
  tabId: number
  url: string
}

export interface Emitted {
  id: string
  data: unknown
  dest: Destination
  url: string
  tabId: number
  runId?: string
  /** From the editor's tester: shown, not sent anywhere. */
  test: boolean
  atMs: number
}

const RUNTIME_ID = 'imux-runtime'
const RUN_WAIT_MS = 60_000

export class ScriptHost {
  private pages = new Set<Page>()
  private waiting = new Map<string, { resolve: (r: RunResult) => void; page: Page; timer: ReturnType<typeof setTimeout> }>()
  private scripts: Script[] = []
  private emitListeners = new Set<(e: Emitted) => void>()
  private logListeners = new Set<(id: string, line: LogLine, runId?: string) => void>()
  private registered = false
  /** Runs of unsaved code (the tester's). */
  private testRuns = new Set<string>()
  /** Refreshes one at a time: two at once could leave the runtime registered or not wrongly. */
  private refreshing: Promise<void> = Promise.resolve()
  /** Why scripts cannot run here, if they cannot. */
  unavailable: string | undefined

  constructor(private readonly store: Store) {}

  async start(): Promise<void> {
    this.store.onChange(() => void this.refresh().catch((err: Error) => console.error('imux: scripts did not refresh:', err)))
    await this.refresh()
  }

  onEmit(listener: (e: Emitted) => void): () => void {
    this.emitListeners.add(listener)
    return () => this.emitListeners.delete(listener)
  }

  onLog(listener: (id: string, line: LogLine, runId?: string) => void): () => void {
    this.logListeners.add(listener)
    return () => this.logListeners.delete(listener)
  }

  /** Scripts changed: the runtime registered or not, and each page sent its own again. */
  refresh(): Promise<void> {
    const next = this.refreshing.then(async () => {
      this.scripts = await this.store.list()
      await this.register(this.scripts.some((s) => s.enabled))
      for (const page of this.pages) this.sendScripts(page)
    })
    this.refreshing = next.catch(() => undefined)
    return next
  }

  /** The enabled scripts whose patterns match `url`. */
  matching(url: string): Script[] {
    return this.scripts.filter((s) => s.enabled && matches(s, url))
  }

  /**
   * Runs the action `id` in a tab it matches: `tabId`'s, else the active
   * tab's if it matches, else the first open tab that does.
   */
  async run(id: string, params: unknown, tabId?: number): Promise<RunResult> {
    const script = this.scripts.find((s) => s.id === id)
    if (!script) throw new Error(`no script ${id}`)
    if (!script.enabled) throw new Error(`${id} is turned off`)
    const page = await this.pageFor(script, tabId)
    return this.send(page, { id, params })
  }

  /** Runs `code` as it is (unsaved) in the top frame of `tabId`. */
  async test(code: string, kind: ScriptKind, tabId: number, params: unknown, id = 'test'): Promise<RunResult> {
    const page = [...this.pages].find((p) => p.tabId === tabId && p.top)
    if (!page) throw new Error(this.unavailable ?? 'the runtime is not in that tab: reload it once scripts are on')
    return this.send(page, { id, params, code, kind })
  }

  /** Tells pages of a browser, session or FDC3 event, for scripts' `event` triggers. */
  event(name: string, data: unknown): void {
    for (const page of this.pages) {
      const wants = [...page.scripts].some((id) =>
        this.scripts.find((s) => s.id === id)?.triggers.some((t) => t.on === 'event' && t.name === name),
      )
      if (wants || page.listens.has(name)) this.post(page, { t: 'event', name, data })
    }
  }

  private async register(on: boolean): Promise<void> {
    const { api, why } = await userScripts()
    this.unavailable = why
    if (!api) {
      this.registered = false
      return
    }
    const present = (await api.getScripts({ ids: [RUNTIME_ID] })).length > 0
    if (on && !present) {
      // Its own world may build functions (scripts are text), and talk to us.
      await api.configureWorld({ messaging: true, csp: "script-src 'self' 'unsafe-eval'" })
      await api.register([
        {
          id: RUNTIME_ID,
          matches: ['<all_urls>'],
          js: [{ file: 'runtime.js' }],
          runAt: 'document_idle',
          allFrames: true,
          world: 'USER_SCRIPT',
        },
      ])
    } else if (!on && present) {
      await api.unregister({ ids: [RUNTIME_ID] })
    }
    // Registering reaches only pages loaded from now on; open ones are given
    // the runtime where the browser allows it (it loads only once a page).
    if (on && !this.registered) this.inject(api)
    this.registered = on
  }

  private inject(api: UserScriptsApi): void {
    const { execute } = api
    if (!execute) return
    void browser.tabs.query({ url: ['http://*/*', 'https://*/*'] }).then((tabs) => {
      for (const tab of tabs) {
        if (tab.id === undefined) continue
        execute
          .call(api, {
            target: { tabId: tab.id, allFrames: true },
            js: [{ file: 'runtime.js' }],
            world: 'USER_SCRIPT',
          })
          .catch(() => undefined)
      }
    })
  }

  /** A page's runtime connected (runtime.onUserScriptConnect, listened for by the background). */
  connected(port: RawPort): void {
    if (port.name !== RUNTIME_PORT || port.sender?.tab?.id === undefined) return port.disconnect()
    const page: Page = {
      port,
      tabId: port.sender.tab.id,
      frameId: port.sender.frameId ?? 0,
      href: port.sender.url ?? '',
      top: (port.sender.frameId ?? 0) === 0,
      scripts: new Set(),
      listens: new Set(),
    }
    this.pages.add(page)
    port.onMessage.addListener((raw) => this.heard(page, raw as FromPage))
    port.onDisconnect.addListener(() => this.drop(page))
  }

  /** A page gone: its runs end now rather than at their timeout. */
  private drop(page: Page): void {
    this.pages.delete(page)
    for (const [runId, wait] of this.waiting) {
      if (wait.page === page) this.settle(runId, { ok: false, error: 'the page went away', logs: [] })
    }
  }

  private heard(page: Page, message: FromPage): void {
    switch (message.t) {
      case 'hello':
        // Which frame it is, the browser says (port.sender), not the page.
        page.href = message.href
        this.sendScripts(page)
        break
      case 'listen':
        page.listens = new Set(Array.isArray(message.names) ? message.names.filter((n) => typeof n === 'string') : [])
        break
      case 'result':
        this.settle(message.runId, {
          ok: message.ok,
          ...(message.ok ? { value: message.value } : { error: message.error ?? 'failed' }),
          logs: message.logs,
        })
        break
      case 'emit': {
        const script = this.scripts.find((s) => s.id === message.id)
        const emitted: Emitted = {
          id: message.id,
          data: message.data,
          dest: { ...(script?.emitTo ?? {}), ...(message.dest ?? {}) },
          url: page.href,
          tabId: page.tabId,
          atMs: Date.now(),
          test: message.test === true || (message.runId !== undefined && this.testRuns.has(message.runId)),
          ...(message.runId ? { runId: message.runId } : {}),
        }
        for (const listener of this.emitListeners) listener(emitted)
        break
      }
      case 'log':
        for (const listener of this.logListeners) listener(message.id, message.line, message.runId)
        break
    }
  }

  private sendScripts(page: Page): void {
    const scripts: PageScript[] = this.matching(page.href).map((s) => ({
      id: s.id,
      name: s.name,
      kind: s.kind,
      version: s.version,
      triggers: s.triggers,
      code: s.code,
    }))
    page.scripts = new Set(scripts.map((s) => s.id))
    this.post(page, { t: 'scripts', scripts })
  }

  private async pageFor(script: Script, tabId?: number): Promise<Page> {
    const tops = [...this.pages].filter((p) => p.top && p.scripts.has(script.id))
    if (tabId !== undefined) {
      const page = tops.find((p) => p.tabId === tabId)
      if (!page) throw new Error((await this.stale(script, [tabId])) ?? `${script.id} is not loaded in tab ${tabId} (does its URL match?)`)
      return page
    }
    const [active] = await browser.tabs.query({ active: true, lastFocusedWindow: true })
    const page = tops.find((p) => p.tabId === active?.id) ?? tops[0]
    if (!page) throw new Error(this.unavailable ?? (await this.stale(script)) ?? `no open tab matches ${script.id}'s URL patterns`)
    return page
  }

  /** Why tabs the script matches have no runtime: they were open before it was registered. */
  private async stale(script: Script, only?: number[]): Promise<string | undefined> {
    if (this.unavailable) return this.unavailable
    const tabs = (await browser.tabs.query({})).filter(
      (t) => t.id !== undefined && t.url !== undefined && matches(script, t.url) && (!only || only.includes(t.id)),
    )
    if (tabs.length === 0) return undefined
    const ids = tabs.map((t) => t.id).join(', ')
    return `${script.id} matches tab ${ids}, which was open before scripts were turned on: reload it`
  }

  private send(page: Page, run: { id: string; params: unknown; code?: string; kind?: ScriptKind }): Promise<RunResult> {
    const runId = crypto.randomUUID()
    if (run.code !== undefined) this.testRuns.add(runId)
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => this.settle(runId, { ok: false, error: `no answer in ${RUN_WAIT_MS / 1000} s`, logs: [] }),
        RUN_WAIT_MS,
      )
      this.waiting.set(runId, { resolve, page, timer })
      this.post(page, { t: 'run', runId, ...run })
    })
  }

  private settle(runId: string, result: Omit<RunResult, 'tabId' | 'url'>): void {
    const wait = this.waiting.get(runId)
    if (!wait) return
    this.waiting.delete(runId)
    this.testRuns.delete(runId)
    clearTimeout(wait.timer)
    wait.resolve({ ...result, tabId: wait.page.tabId, url: wait.page.href })
  }

  private post(page: Page, message: ToPage): void {
    try {
      page.port.postMessage(message)
    } catch {
      this.drop(page)
    }
  }
}
