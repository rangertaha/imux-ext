// The desktop agent pages are given: a part of the imux session's FDC3.
// User channels are the session's (fdc3.channels), contexts are broadcast
// and heard there (fdc3.broadcast, fdc3.context.CHANNEL), and intents are
// declared, raised and answered there (fdc3.intent.add, fdc3.raise,
// fdc3.result), so pages, terminal panes and scripts share one set. Which
// user channel a page is on is the browser's to keep (a page is no pane);
// app channels are the browser's own.

import { Errors, FDC3_PORT, TAG, isContext, type ChannelInfo, type Context, type Op, type OpRequest, type Push } from './protocol.js'
import { topicWord } from '../shared/topics.js'

interface RawPort {
  name: string
  sender?: { tab?: { id?: number }; frameId?: number; url?: string; origin?: string }
  postMessage(message: unknown): void
  onMessage: { addListener(listener: (message: unknown) => void): void }
  onDisconnect: { addListener(listener: () => void): void }
}

interface Instance {
  port: RawPort
  appId: string
  instanceId: string
  /** Its app name in the session, for its intents: `browser.NAME.tTAB_FRAME`. */
  app: string
  userChannel: string | null
  contextListeners: Map<string, { contextType: string | null; channelId: string | null }>
  intentListeners: Map<string, string>
}

/** What the agent needs of the rest of the extension. */
export interface AgentHost {
  version: string
  /** The browser's service in the session: `browser.NAME`. */
  service(): string
  /** Calls a method of the session. */
  call(method: string, params: unknown): Promise<unknown>
  /** The intents enabled action scripts handle. */
  scriptIntents(): string[]
  /** The first action script handling `intent`. */
  scriptFor(intent: string): { id: string; name: string } | undefined
  /** Runs an action script: throws if it could not be run at all. */
  runScript(id: string, params: unknown): Promise<{ ok: boolean; value?: unknown; error?: string }>
  /** A context went by, for scripts' `fdc3:TYPE` triggers. */
  heard(context: Context, channelId: string): void
}

interface SessionChannel {
  id: string
  name?: string
  colour?: string
}

interface Handler {
  pane?: number
  app?: string
  intent: string
}

/** A context the session told of: `fdc3.context.CHANNEL`. */
interface ContextEvent {
  channel?: unknown
  context?: unknown
  from?: unknown
}

/** An intent raised to one of the browser's apps: `fdc3.app.NAME`. */
interface IntentEvent {
  kind?: unknown
  id?: unknown
  intent?: unknown
  context?: unknown
  from?: unknown
}

const WAIT_RESULT_MS = 10 * 60_000

/** An invocation id as the session has it: its ids are numbers, a page's FDC3 gives strings. */
function sessionId(id: string): number | string {
  return /^\d+$/.test(id) ? Number(id) : id
}

export class DesktopAgent {
  private instances = new Set<Instance>()
  private appChannels = new Map<string, ChannelInfo>()
  /** App channels' newest contexts (user channels' are the session's). */
  private appLast = new Map<string, Map<string, Context>>()
  /** Broadcasts made here: the page that made one does not hear it back from the session. */
  private ownBroadcasts: { channel: string; json: string; from: Instance; atMs: number }[] = []
  private scriptIntentsDeclared: string[] = []

  constructor(private readonly host: AgentHost) {}

  /** The session topics it hears. */
  topics(): string[] {
    const service = this.host.service()
    return ['fdc3.context.*', `fdc3.app.${service}`, `fdc3.app.${service}.*`]
  }

  /** A relay connected for a page given `window.fdc3`. */
  connected(port: RawPort): void {
    if (port.name !== FDC3_PORT || port.sender?.tab?.id === undefined) return
    const url = port.sender.url ?? ''
    let appId = 'unknown'
    try {
      appId = new URL(url).host || url
    } catch {
      // keep unknown
    }
    const tab = port.sender.tab.id
    const frame = port.sender.frameId ?? 0
    const instance: Instance = {
      port,
      appId,
      instanceId: `${tab}:${frame}`,
      app: `${this.host.service()}.${topicWord(`t${tab}_${frame}`)}`,
      userChannel: null,
      contextListeners: new Map(),
      intentListeners: new Map(),
    }
    this.instances.add(instance)
    port.onMessage.addListener((raw) => void this.handle(instance, raw as OpRequest))
    port.onDisconnect.addListener(() => {
      this.instances.delete(instance)
      // The session keeps a handler until told: its intents go with it.
      if (instance.intentListeners.size > 0) void this.host.call('fdc3.intent.remove', { app: instance.app }).catch(() => undefined)
    })
  }

  /** A session event on one of its topics. */
  fromSession(topic: string, data: unknown): void {
    if (typeof data !== 'object' || data === null) return
    if (topic.startsWith('fdc3.context.')) this.contextHeard(data as ContextEvent)
    else if (topic.startsWith('fdc3.app.')) void this.intentHeard(topic.slice('fdc3.app.'.length), data as IntentEvent)
  }

  /** A context from a script's `imux.emit`, on a channel. */
  async fromScript(channelId: string, context: Context, _scriptId: string): Promise<void> {
    if (this.appChannels.has(channelId)) return this.deliverApp(channelId, context, null)
    await this.host.call('fdc3.broadcast', { channel: channelId, context })
  }

  /** The intents scripts handle, declared in the session as the browser's own app. */
  async syncScriptIntents(): Promise<void> {
    const app = this.host.service()
    const next = [...new Set(this.host.scriptIntents())].sort()
    if (next.join('\n') === this.scriptIntentsDeclared.join('\n')) return
    if (this.scriptIntentsDeclared.length > 0) await this.host.call('fdc3.intent.remove', { app }).catch(() => undefined)
    for (const intent of next) await this.host.call('fdc3.intent.add', { intent, app })
    this.scriptIntentsDeclared = next
  }

  /**
   * Joined the session (again): handlers left from before (the session keeps
   * them after a disconnect) are taken away, and the browser's declared anew.
   */
  async joined(): Promise<void> {
    const service = this.host.service()
    try {
      const { handlers } = (await this.host.call('fdc3.intents', {})) as { handlers?: Handler[] }
      const stale = new Set((handlers ?? []).map((h) => h.app).filter((a): a is string => a === service || (a?.startsWith(`${service}.`) ?? false)))
      for (const app of stale) await this.host.call('fdc3.intent.remove', { app }).catch(() => undefined)
    } catch (err) {
      console.warn('imux: stale intents:', (err as Error).message)
    }
    this.scriptIntentsDeclared = []
    await this.syncScriptIntents().catch((err: Error) => console.warn("imux: scripts' intents:", err.message))
    for (const instance of this.instances) {
      for (const intent of new Set(instance.intentListeners.values())) {
        await this.host.call('fdc3.intent.add', { intent, app: instance.app }).catch(() => undefined)
      }
    }
  }

  private push(instance: Instance, message: Push): void {
    try {
      instance.port.postMessage(message)
    } catch {
      this.instances.delete(instance)
    }
  }

  private async handle(instance: Instance, request: OpRequest): Promise<void> {
    if (request?.[TAG] !== 'req') return
    try {
      const value = await this.op(instance, request.body)
      this.push(instance, { [TAG]: 'res', id: request.id, ok: true, value: value ?? null })
    } catch (err) {
      this.push(instance, { [TAG]: 'res', id: request.id, ok: false, error: (err as Error).message })
    }
  }

  private async userChannels(): Promise<ChannelInfo[]> {
    const answer = (await this.host.call('fdc3.channels', {})) as { channels?: SessionChannel[] }
    return (answer.channels ?? []).map((c) => ({
      id: c.id,
      type: 'user',
      displayMetadata: { name: c.name ?? c.id, ...(c.colour ? { color: c.colour } : {}), glyph: c.id.split('.').pop() ?? c.id },
    }))
  }

  private async current(channelId: string, contextType: string | null): Promise<Context | null> {
    if (this.appChannels.has(channelId)) {
      const contexts = this.appLast.get(channelId)
      return (contextType ? contexts?.get(contextType) : contexts?.get('*')) ?? null
    }
    const answer = (await this.host.call('fdc3.context', { channel: channelId, ...(contextType ? { type: contextType } : {}) })) as {
      context?: unknown
    }
    return isContext(answer.context) ? answer.context : null
  }

  private async op(instance: Instance, body: Op): Promise<unknown> {
    switch (body.op) {
      case 'getInfo':
        return {
          fdc3Version: '2.2',
          provider: 'imux',
          providerVersion: this.host.version,
          optionalFeatures: { OriginatingAppMetadata: true, UserChannelMembershipAPIs: true, DesktopAgentBridging: false },
          appMetadata: { appId: instance.appId, instanceId: instance.instanceId },
        }
      case 'broadcast': {
        if (!isContext(body.context)) throw new Error(Errors.MalformedContext)
        const channel = body.channelId ?? instance.userChannel
        // Not on a channel: a broadcast goes nowhere, as FDC3 says.
        if (!channel) return null
        if (this.appChannels.has(channel)) {
          this.deliverApp(channel, body.context, instance)
          return null
        }
        this.ownBroadcasts.push({ channel, json: JSON.stringify(body.context), from: instance, atMs: Date.now() })
        await this.host.call('fdc3.broadcast', { channel, context: body.context })
        return null
      }
      case 'addContextListener': {
        const listener = { contextType: body.contextType ?? null, channelId: body.channelId ?? null }
        instance.contextListeners.set(body.listenerId, listener)
        // On the user channel the app is in: its current context at once (FDC3 2).
        if (listener.channelId === null && instance.userChannel) {
          const context = await this.current(instance.userChannel, listener.contextType)
          if (context) this.push(instance, { [TAG]: 'context', listenerId: body.listenerId, context })
        }
        return null
      }
      case 'removeListener': {
        instance.contextListeners.delete(body.listenerId)
        const intent = instance.intentListeners.get(body.listenerId)
        instance.intentListeners.delete(body.listenerId)
        if (intent && ![...instance.intentListeners.values()].includes(intent)) {
          await this.host.call('fdc3.intent.remove', { intent, app: instance.app }).catch(() => undefined)
        }
        return null
      }
      case 'getUserChannels':
        return this.userChannels()
      case 'joinUserChannel': {
        const channel = (await this.userChannels()).find((c) => c.id === body.channelId)
        if (!channel) throw new Error(Errors.NoChannelFound)
        instance.userChannel = channel.id
        this.push(instance, { [TAG]: 'channel', channel })
        for (const [listenerId, listener] of instance.contextListeners) {
          if (listener.channelId !== null) continue
          const context = await this.current(channel.id, listener.contextType)
          if (context) this.push(instance, { [TAG]: 'context', listenerId, context })
        }
        return channel
      }
      case 'leaveCurrentChannel':
        instance.userChannel = null
        this.push(instance, { [TAG]: 'channel', channel: null })
        return null
      case 'getCurrentChannel':
        if (!instance.userChannel) return null
        return (await this.userChannels()).find((c) => c.id === instance.userChannel) ?? null
      case 'getOrCreateChannel': {
        if (!body.channelId) throw new Error(Errors.CreationFailed)
        if ((await this.userChannels()).some((c) => c.id === body.channelId)) throw new Error(Errors.AccessDenied)
        let channel = this.appChannels.get(body.channelId)
        if (!channel) this.appChannels.set(body.channelId, (channel = { id: body.channelId, type: 'app' }))
        return channel
      }
      case 'getCurrentContext':
        return this.current(body.channelId, body.contextType ?? null)
      case 'addIntentListener': {
        const known = [...instance.intentListeners.values()].includes(body.intent)
        instance.intentListeners.set(body.listenerId, body.intent)
        if (!known) await this.host.call('fdc3.intent.add', { intent: body.intent, app: instance.app })
        return null
      }
      case 'raiseIntent':
        return this.raise(body.intent, body.context)
      case 'raiseIntentForContext': {
        if (!isContext(body.context)) throw new Error(Errors.MalformedContext)
        const { intents } = (await this.host.call('fdc3.intents', { type: body.context.type })) as { intents?: string[] }
        const names = [...new Set(intents ?? [])]
        if (names.length === 0) throw new Error(Errors.NoAppsFound)
        // Several could take it: a resolver would have to ask, and there is none.
        if (names.length > 1) throw new Error(Errors.ResolverUnavailable)
        return this.raise(names[0]!, body.context)
      }
      case 'findIntent': {
        const type = body.context && isContext(body.context) ? { type: body.context.type } : {}
        const { handlers } = (await this.host.call('fdc3.intents', { intent: body.intent, ...type })) as { handlers?: Handler[] }
        if (!handlers || handlers.length === 0) throw new Error(Errors.NoAppsFound)
        return { intent: { name: body.intent, displayName: body.intent }, apps: handlers.map(appOf) }
      }
      case 'findIntentsByContext': {
        if (!isContext(body.context)) throw new Error(Errors.MalformedContext)
        const { handlers } = (await this.host.call('fdc3.intents', { type: body.context.type })) as { handlers?: Handler[] }
        const byIntent = new Map<string, Record<string, unknown>[]>()
        for (const h of handlers ?? []) byIntent.set(h.intent, [...(byIntent.get(h.intent) ?? []), appOf(h)])
        if (byIntent.size === 0) throw new Error(Errors.NoAppsFound)
        return [...byIntent].map(([name, apps]) => ({ intent: { name, displayName: name }, apps }))
      }
      case 'intentResult':
        // A page's handler answered an intent the session raised to it.
        await this.host.call('fdc3.result', {
          id: sessionId(body.invocationId),
          result: body.ok ? (body.value ?? null) : { error: Errors.IntentHandlerRejected },
        })
        return null
      case 'getResult':
        return this.result(body.invocationId)
    }
  }

  /** Raises an intent in the session; resolves once delivered, its result through getResult. */
  private async raise(intent: string, context: Context): Promise<unknown> {
    if (!isContext(context)) throw new Error(Errors.MalformedContext)
    let raised: { id?: unknown; handler?: Handler }
    try {
      raised = (await this.host.call('fdc3.raise', { intent, context })) as typeof raised
    } catch (err) {
      const message = (err as Error).message
      // The session's words, made FDC3's.
      if (/several|more than one/i.test(message)) throw new Error(Errors.ResolverUnavailable, { cause: err })
      if (/no handler|nobody|none takes|no one/i.test(message)) throw new Error(Errors.NoAppsFound, { cause: err })
      throw err
    }
    return {
      source: raised.handler ? appOf({ ...raised.handler, intent }) : { appId: 'unknown' },
      intent,
      invocationId: String(raised.id),
    }
  }

  /** A raised intent's result, once its handler gives one (the session keeps it ten minutes). */
  private async result(id: string): Promise<unknown> {
    const until = Date.now() + WAIT_RESULT_MS
    for (let wait = 100; Date.now() < until; wait = Math.min(wait * 2, 2000)) {
      const raised = (await this.host.call('fdc3.raised', { id: sessionId(id) })) as { done?: boolean; result?: unknown }
      if (raised.done) {
        const result = raised.result as { error?: unknown } | null | undefined
        if (result && typeof result === 'object' && typeof result.error === 'string') throw new Error(result.error)
        return result ?? null
      }
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
    throw new Error(Errors.NoResultReturned)
  }

  private contextHeard(event: ContextEvent): void {
    if (typeof event.channel !== 'string' || !isContext(event.context)) return
    const channel = event.channel
    const context = event.context
    const json = JSON.stringify(context)
    const now = Date.now()
    this.ownBroadcasts = this.ownBroadcasts.filter((b) => now - b.atMs < 10_000)
    const own = this.ownBroadcasts.findIndex((b) => b.channel === channel && b.json === json)
    const from = own >= 0 ? this.ownBroadcasts.splice(own, 1)[0]!.from : null
    for (const instance of this.instances) {
      if (instance === from) continue
      for (const [listenerId, listener] of instance.contextListeners) {
        const onIt = listener.channelId === null ? instance.userChannel === channel : listener.channelId === channel
        if (!onIt || (listener.contextType && listener.contextType !== context.type)) continue
        this.push(instance, { [TAG]: 'context', listenerId, context, source: { appId: describeFrom(event.from) } })
      }
    }
    this.host.heard(context, channel)
  }

  private deliverApp(channelId: string, context: Context, from: Instance | null): void {
    let contexts = this.appLast.get(channelId)
    if (!contexts) this.appLast.set(channelId, (contexts = new Map()))
    contexts.set(context.type, context)
    contexts.set('*', context)
    for (const instance of this.instances) {
      if (instance === from) continue
      for (const [listenerId, listener] of instance.contextListeners) {
        if (listener.channelId !== channelId || (listener.contextType && listener.contextType !== context.type)) continue
        this.push(instance, { [TAG]: 'context', listenerId, context, source: { appId: from?.appId ?? 'imux-script' } })
      }
    }
    this.host.heard(context, channelId)
  }

  private async intentHeard(app: string, event: IntentEvent): Promise<void> {
    if (event.kind !== undefined && event.kind !== 'intent') return
    if (typeof event.intent !== 'string' || !isContext(event.context)) return
    if (typeof event.id !== 'string' && typeof event.id !== 'number') return
    const id = String(event.id)
    const intent = event.intent
    const context = event.context
    const source = { appId: describeFrom(event.from) }
    // To the browser's own app: an action script handles it.
    if (app === this.host.service()) {
      const script = this.host.scriptFor(intent)
      let result: unknown
      if (!script) result = { error: Errors.NoAppsFound }
      else {
        try {
          const run = await this.host.runScript(script.id, { intent, context, source })
          result = run.ok ? (run.value ?? null) : { error: Errors.IntentHandlerRejected }
        } catch {
          result = { error: Errors.IntentDeliveryFailed }
        }
      }
      await this.host.call('fdc3.result', { id: event.id, result }).catch(() => undefined)
      return
    }
    // To a page: its listener handles it, and answers with intentResult.
    const instance = [...this.instances].find((i) => i.app === app)
    const listenerId = instance ? [...instance.intentListeners].find(([, name]) => name === intent)?.[0] : undefined
    if (!instance || !listenerId) {
      await this.host.call('fdc3.result', { id: event.id, result: { error: Errors.IntentDeliveryFailed } }).catch(() => undefined)
      return
    }
    this.push(instance, { [TAG]: 'intent', listenerId, invocationId: id, context, source })
  }
}

function appOf(handler: Handler): Record<string, unknown> {
  if (handler.app) return { appId: handler.app, title: handler.app }
  return { appId: `imux-pane/${handler.pane ?? '?'}`, title: `pane ${handler.pane ?? '?'}` }
}

function describeFrom(from: unknown): string {
  if (typeof from === 'number') return `imux-pane/${from}`
  if (typeof from === 'string' && from !== '') return from
  return 'imux'
}
