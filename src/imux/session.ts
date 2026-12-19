// The browser as a service of the local imux session: imux's native host
// (`imux native-host`, installed with imux) joins the session for it, and
// carries the session's service protocol, one message each way, over
// native messaging. The browser provides `browser.NAME.*`, which the
// session and, through its mesh, other nodes call with their role; it
// publishes and subscribes to the session's topics and calls its methods.

import browser from 'webextension-polyfill'
import { atLeast, isRole, type Role } from '../shared/roles.js'

/** The native host imux installs. */
export const HOST = 'io.github.rangertaha.imux'
/** How long a call to the session waits for its answer. */
export const CALL_WAIT_MS = 30_000

/** Who made a call, as the session says. */
export interface Caller {
  /** The peer or service that called, when the session says; else its role. */
  name: string
  role: Role
}

export type MethodHandler = (params: unknown, caller: Caller) => Promise<unknown>

export interface Method {
  /** The least role a caller needs. */
  role: Role
  handler: MethodHandler
}

export interface Audit {
  atMs: number
  peer: string
  method: string
  status: string
}

export type State = 'off' | 'connecting' | 'on' | 'missing'

export interface Status {
  state: State
  /** The session joined, once it is. */
  session: string | null
  /** The service's name there: `browser.NAME`. */
  service: string | null
  role: string | null
  error: string | null
}

interface NativePort {
  postMessage(message: unknown): void
  disconnect(): void
  onMessage: { addListener(listener: (message: unknown) => void): void }
  onDisconnect: { addListener(listener: (port: { error?: { message?: string } }) => void): void }
  error?: { message?: string }
}

/** What the kernel sends (docs/extending.md, Messages). */
type FromKernel =
  | { welcome: { service: number; session: string; protocol: number; role: string } }
  | { event: { topic: string; data: unknown } }
  | { call: { id: string | number; method: string; params: unknown; role: string; peer?: string } }
  | { reply: { id: string | number; result: { Ok?: unknown; Err?: string } } }
  | { refused: { message: string; topic?: string } }
  | { error: string }

export class ImuxSession {
  private port: NativePort | null = null
  private methods = new Map<string, Method>()
  private topics = new Set<string>()
  private pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private nextId = 1
  private retries = 0
  private retry: ReturnType<typeof setTimeout> | undefined
  private wanted: { session: string | null; name: string } | null = null
  private status_: Status = { state: 'off', session: null, service: null, role: null, error: null }
  private eventListeners = new Set<(topic: string, data: unknown) => void>()
  private stateListeners = new Set<(status: Status) => void>()
  private auditListeners = new Set<(entry: Audit) => void>()

  constructor(private readonly connectNative: (host: string) => NativePort = (host) => browser.runtime.connectNative(host) as unknown as NativePort) {}

  status(): Status {
    return { ...this.status_ }
  }

  /** The service's name: `browser.NAME`. */
  get service(): string {
    return `browser.${this.wanted?.name ?? 'browser'}`
  }

  /** Joins `session` (null: imux's default) as `browser.NAME`; again if either changed. */
  start(session: string | null, name: string): void {
    const same = this.wanted?.session === session && this.wanted?.name === name
    this.wanted = { session, name }
    if (same && this.port) return
    this.close()
    this.retries = 0
    this.connect()
  }

  stop(): void {
    this.wanted = null
    this.close()
    this.set({ state: 'off', session: null, service: null, role: null, error: null })
  }

  /** Connects now if it is not connected (an alarm's, or the user's, nudge). */
  reconnect(): void {
    if (this.wanted && !this.port) {
      this.retries = 0
      this.connect()
    }
  }

  /** The methods it provides, by the name after `browser.NAME.`. */
  provide(methods: Map<string, Method>): void {
    this.methods = methods
    if (this.status_.state === 'on') this.sendProvide()
  }

  /** The session topics it hears (exact, `prefix.*`, or `*`). */
  subscribe(topics: Iterable<string>): void {
    const next = new Set(topics)
    const gone = [...this.topics].filter((t) => !next.has(t))
    const added = [...next].filter((t) => !this.topics.has(t))
    this.topics = next
    if (this.status_.state !== 'on') return
    if (gone.length > 0) this.send({ unsubscribe: { topics: gone } })
    if (added.length > 0) this.send({ subscribe: { topics: added } })
  }

  /** Publishes an event in the session. */
  publish(topic: string, data: unknown): void {
    if (this.status_.state !== 'on') throw new Error('not joined to an imux session')
    this.send({ publish: { topic, data } })
  }

  /** Calls a method of the session (or of a service in it). */
  call(method: string, params: unknown = {}): Promise<unknown> {
    if (this.status_.state !== 'on') return Promise.reject(new Error('not joined to an imux session'))
    // A number: the kernel drops a service that sends any other id.
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id))
        reject(new Error(`${method}: no answer in ${CALL_WAIT_MS / 1000} s`))
      }, CALL_WAIT_MS)
      this.pending.set(String(id), { resolve, reject, timer })
      this.send({ call: { id, method, params } })
    })
  }

  onEvent(listener: (topic: string, data: unknown) => void): () => void {
    this.eventListeners.add(listener)
    return () => this.eventListeners.delete(listener)
  }

  onState(listener: (status: Status) => void): () => void {
    this.stateListeners.add(listener)
    return () => this.stateListeners.delete(listener)
  }

  onAudit(listener: (entry: Audit) => void): () => void {
    this.auditListeners.add(listener)
    return () => this.auditListeners.delete(listener)
  }

  private connect(): void {
    const wanted = this.wanted
    if (!wanted) return
    clearTimeout(this.retry)
    this.set({ ...this.status_, state: 'connecting', error: null })
    let port: NativePort
    try {
      port = this.connectNative(HOST)
    } catch (err) {
      this.set({ ...this.status_, state: 'missing', error: (err as Error).message })
      return
    }
    this.port = port
    port.onMessage.addListener((raw) => {
      if (this.port === port) this.heard(raw as FromKernel)
    })
    port.onDisconnect.addListener((p) => {
      if (this.port !== port) return
      this.port = null
      const why = p?.error?.message ?? port.error?.message ?? (browser.runtime.lastError as { message?: string } | undefined)?.message
      this.dropped(why ?? 'imux closed the connection')
    })
    port.postMessage({ session: wanted.session, name: wanted.name })
  }

  private dropped(why: string): void {
    for (const [id, wait] of this.pending) {
      clearTimeout(wait.timer)
      wait.reject(new Error(`the imux session went away: ${why}`))
      this.pending.delete(id)
    }
    // The host is not installed: say so, and wait for the user (or an alarm) rather than retry.
    const missing = /not found|not registered|no such native application|access to the specified native messaging host is forbidden/i.test(why)
    this.set({ state: missing ? 'missing' : 'connecting', session: null, service: null, role: null, error: why })
    if (missing || !this.wanted) return
    this.retries = Math.min(this.retries + 1, 6)
    this.retry = setTimeout(() => this.connect(), 500 * 2 ** this.retries)
  }

  private close(): void {
    clearTimeout(this.retry)
    const port = this.port
    this.port = null
    port?.disconnect()
  }

  private heard(message: FromKernel): void {
    if ('welcome' in message) {
      const w = message.welcome
      this.retries = 0
      this.set({ state: 'on', session: w.session, service: this.service, role: w.role, error: null })
      this.send({ hello: { name: this.service, protocol: 0, capabilities: ['browser', 'fdc3'] } })
      this.sendProvide()
      if (this.topics.size > 0) this.send({ subscribe: { topics: [...this.topics] } })
    } else if ('error' in message) {
      // The host could not join (no session running, say): it exits, and the disconnect retries.
      this.set({ ...this.status_, error: String(message.error) })
    } else if ('event' in message) {
      for (const listener of this.eventListeners) listener(message.event.topic, message.event.data)
    } else if ('call' in message) {
      void this.answer(message.call)
    } else if ('reply' in message) {
      const wait = this.pending.get(String(message.reply.id))
      if (!wait) return
      this.pending.delete(String(message.reply.id))
      clearTimeout(wait.timer)
      const result = message.reply.result ?? {}
      if ('Err' in result && result.Err !== undefined) wait.reject(new Error(result.Err))
      else wait.resolve(result.Ok ?? null)
    } else if ('refused' in message) {
      console.warn('imux: refused:', message.refused.message)
      this.set({ ...this.status_, error: message.refused.message })
    }
  }

  private async answer(call: { id: string | number; method: string; params: unknown; role: string; peer?: string }): Promise<void> {
    const prefix = `${this.service}.`
    const short = call.method.startsWith(prefix) ? call.method.slice(prefix.length) : ''
    const role: Role = isRole(call.role) ? call.role : 'viewer'
    const caller: Caller = { name: typeof call.peer === 'string' && call.peer !== '' ? call.peer : role, role }
    let result: { Ok: unknown } | { Err: string }
    try {
      const found = this.methods.get(short)
      if (!found) throw new Error(`no method ${call.method}`)
      // The kernel checks the role too (provide's roles); this is the browser's own.
      if (!atLeast(role, found.role)) throw new Error(`${call.method} needs ${found.role}, not ${role}`)
      result = { Ok: (await found.handler(call.params ?? {}, caller)) ?? null }
      this.audit(caller.name, call.method, 'ok')
    } catch (err) {
      result = { Err: (err as Error).message }
      this.audit(caller.name, call.method, `refused: ${(err as Error).message}`)
    }
    this.send({ reply: { id: call.id, result } })
  }

  private sendProvide(): void {
    const names = [...this.methods.keys()].map((m) => `${this.service}.${m}`)
    const roles = Object.fromEntries([...this.methods].map(([m, { role }]) => [`${this.service}.${m}`, role]))
    if (names.length > 0) this.send({ provide: { methods: names, roles } })
  }

  private send(message: unknown): void {
    try {
      this.port?.postMessage(message)
    } catch (err) {
      this.dropped((err as Error).message)
    }
  }

  private set(status: Status): void {
    this.status_ = status
    for (const listener of this.stateListeners) listener(this.status())
  }

  private audit(peer: string, method: string, status: string): void {
    const entry: Audit = { atMs: Date.now(), peer, method, status }
    for (const listener of this.auditListeners) listener(entry)
  }
}
