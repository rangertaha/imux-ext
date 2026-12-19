// A desktop agent in the background: user and app channels shared by the
// browser's pages, its scripts and, by gossip, the imux mesh; intents
// handled by pages that listen for them and by action scripts.

import { Errors, FDC3_PORT, TAG, USER_CHANNELS, isContext, type ChannelInfo, type Context, type Op, type OpRequest, type Push } from './protocol.js'
import { topicWord } from '../mesh/guard.js'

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
  userChannel: string | null
  contextListeners: Map<string, { contextType: string | null; channelId: string | null }>
  intentListeners: Map<string, string>
}

interface IntentHandler {
  kind: 'page' | 'script'
  appId: string
  instanceId?: string
  title: string
}

/** What the agent needs of the rest of the extension. */
export interface AgentHost {
  version: string
  /** Action scripts handling `intent`, by id and name. */
  scriptsFor(intent: string): { id: string; name: string }[]
  /** Every intent an action script handles. */
  scriptIntents(): string[]
  /** Runs an action script: throws if it could not be run at all. */
  runScript(id: string, params: unknown): Promise<{ ok: boolean; value?: unknown; error?: string }>
  /** Sends a channel's context to the mesh; resolves once sent. */
  publish(topic: string, data: unknown): Promise<void>
  /** The mesh topics the agent wants. */
  wantTopics(topics: string[]): void
  /** A context went out, for scripts' `fdc3:TYPE` triggers. */
  heard(context: Context, channelId: string): void
}

/** A context as it goes out on the mesh. */
interface MeshContext {
  channel: string
  context: Context
  source: { appId: string; instanceId?: string }
}

const MESH_PREFIX = 'fdc3.channel'

export function meshTopic(channelId: string): string {
  // `fdc3.channel.1` is a topic already; others are made one word.
  return channelId.startsWith(`${MESH_PREFIX}.`) && /^fdc3\.channel\.[A-Za-z0-9_-]+$/.test(channelId)
    ? channelId
    : `${MESH_PREFIX}.app.${topicWord(channelId)}`
}

export class DesktopAgent {
  private instances = new Set<Instance>()
  private appChannels = new Map<string, ChannelInfo>()
  private last = new Map<string, Map<string, Context>>()
  /** Intents raised to pages, waiting for their handler's result. */
  private waiting = new Map<string, { resolve: (value: unknown) => void; reject: (err: Error) => void; target: Instance }>()
  /** Their results, for the raiser's getResult. */
  private results = new Map<string, { raiser: Instance; result: Promise<unknown> }>()

  constructor(private readonly host: AgentHost) {}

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
    const instance: Instance = {
      port,
      appId,
      instanceId: `${port.sender.tab.id}:${port.sender.frameId ?? 0}`,
      userChannel: null,
      contextListeners: new Map(),
      intentListeners: new Map(),
    }
    this.instances.add(instance)
    port.onMessage.addListener((raw) => void this.handle(instance, raw as OpRequest))
    port.onDisconnect.addListener(() => {
      this.instances.delete(instance)
      // Intents its page was handling end now, not at their timeout.
      for (const [id, wait] of this.waiting) {
        if (wait.target !== instance) continue
        this.waiting.delete(id)
        wait.reject(new Error(Errors.IntentDeliveryFailed))
      }
      for (const [id, entry] of this.results) if (entry.raiser === instance) this.results.delete(id)
      this.wantTopics()
    })
  }

  /** A context from the mesh (a `fdc3.channel.*` event, on `topic`). */
  fromMesh(data: unknown, node: string, topic: string): void {
    if (typeof data !== 'object' || data === null) return
    const message = data as Partial<MeshContext>
    if (typeof message.channel !== 'string' || !isContext(message.context)) return
    // On the channel its topic is for: a context does not jump channels.
    if (meshTopic(message.channel) !== topic) return
    // Only channels someone here has: what the mesh sends is not kept for ever.
    if (!this.known(message.channel)) return
    const appId = typeof message.source?.appId === 'string' ? message.source.appId : 'unknown'
    void this.deliver(message.channel, message.context, { appId: `${node}/${appId}` }, null, false).catch((err: unknown) =>
      console.warn('imux: a context from the mesh:', (err as Error).message),
    )
  }

  /** A context from a script's `imux.emit` (an emitter sending to a channel). */
  async fromScript(channelId: string, context: Context, scriptId: string): Promise<void> {
    await this.deliver(channelId, context, { appId: `imux-script/${scriptId}` }, null, true)
  }

  /** The mesh topics wanted: user channels, and app channels someone listens on. */
  topics(): string[] {
    const topics = new Set(USER_CHANNELS.map((c) => meshTopic(c.id)))
    for (const instance of this.instances) {
      for (const listener of instance.contextListeners.values()) {
        if (listener.channelId) topics.add(meshTopic(listener.channelId))
      }
    }
    return [...topics]
  }

  private known(channelId: string): boolean {
    if (USER_CHANNELS.some((c) => c.id === channelId) || this.appChannels.has(channelId)) return true
    for (const instance of this.instances) {
      for (const listener of instance.contextListeners.values()) if (listener.channelId === channelId) return true
    }
    return false
  }

  private wantTopics(): void {
    this.host.wantTopics(this.topics())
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

  private async op(instance: Instance, body: Op): Promise<unknown> {
    switch (body.op) {
      case 'getInfo':
        return {
          fdc3Version: '2.2',
          provider: 'imux-ext',
          providerVersion: this.host.version,
          optionalFeatures: { OriginatingAppMetadata: true, UserChannelMembershipAPIs: true, DesktopAgentBridging: false },
          appMetadata: { appId: instance.appId, instanceId: instance.instanceId },
        }
      case 'broadcast': {
        if (!isContext(body.context)) throw new Error(Errors.MalformedContext)
        const channel = body.channelId ?? instance.userChannel
        // Not on a channel: a broadcast goes nowhere, as FDC3 says.
        if (!channel) return null
        await this.deliver(channel, body.context, { appId: instance.appId, instanceId: instance.instanceId }, instance, true)
        return null
      }
      case 'addContextListener': {
        const listener = { contextType: body.contextType ?? null, channelId: body.channelId ?? null }
        instance.contextListeners.set(body.listenerId, listener)
        this.wantTopics()
        // A listener on the user channel the app is in gets its current context
        // at once (FDC3 2); an app channel's gets nothing old.
        if (listener.channelId === null && instance.userChannel) {
          const context = this.current(instance.userChannel, listener.contextType)
          if (context) this.push(instance, { [TAG]: 'context', listenerId: body.listenerId, context })
        }
        return null
      }
      case 'removeListener':
        instance.contextListeners.delete(body.listenerId)
        instance.intentListeners.delete(body.listenerId)
        this.wantTopics()
        return null
      case 'getUserChannels':
        return USER_CHANNELS
      case 'joinUserChannel': {
        const channel = USER_CHANNELS.find((c) => c.id === body.channelId)
        if (!channel) throw new Error(Errors.NoChannelFound)
        instance.userChannel = channel.id
        this.push(instance, { [TAG]: 'channel', channel })
        // Listeners on the user channel get its current context when it is joined.
        for (const [listenerId, listener] of instance.contextListeners) {
          if (listener.channelId !== null) continue
          const context = this.current(channel.id, listener.contextType)
          if (context) this.push(instance, { [TAG]: 'context', listenerId, context })
        }
        return channel
      }
      case 'leaveCurrentChannel':
        instance.userChannel = null
        this.push(instance, { [TAG]: 'channel', channel: null })
        return null
      case 'getCurrentChannel':
        return USER_CHANNELS.find((c) => c.id === instance.userChannel) ?? null
      case 'getOrCreateChannel': {
        if (USER_CHANNELS.some((c) => c.id === body.channelId)) throw new Error(Errors.AccessDenied)
        if (!body.channelId) throw new Error(Errors.CreationFailed)
        let channel = this.appChannels.get(body.channelId)
        if (!channel) this.appChannels.set(body.channelId, (channel = { id: body.channelId, type: 'app' }))
        return channel
      }
      case 'getCurrentContext':
        return this.current(body.channelId, body.contextType ?? null) ?? null
      case 'addIntentListener':
        instance.intentListeners.set(body.listenerId, body.intent)
        return null
      case 'raiseIntent':
        return this.raise(instance, body.intent, body.context)
      case 'raiseIntentForContext': {
        if (!isContext(body.context)) throw new Error(Errors.MalformedContext)
        // Handlers here do not say which contexts they take, so with more
        // than one intent to choose from, a resolver would have to ask: there is none.
        const intents = [...this.handlers(null).keys()]
        if (intents.length === 0) throw new Error(Errors.NoAppsFound)
        if (intents.length > 1) throw new Error(Errors.ResolverUnavailable)
        return this.raise(instance, intents[0]!, body.context)
      }
      case 'findIntent': {
        const apps = this.handlers(body.intent).get(body.intent) ?? []
        if (apps.length === 0) throw new Error(Errors.NoAppsFound)
        return { intent: { name: body.intent, displayName: body.intent }, apps: apps.map(appOf) }
      }
      case 'findIntentsByContext': {
        if (!isContext(body.context)) throw new Error(Errors.MalformedContext)
        const found = [...this.handlers(null)].map(([name, apps]) => ({
          intent: { name, displayName: name },
          apps: apps.map(appOf),
        }))
        if (found.length === 0) throw new Error(Errors.NoAppsFound)
        return found
      }
      case 'intentResult': {
        const wait = this.waiting.get(body.invocationId)
        if (!wait) return null
        // Only from the page it was raised to.
        if (wait.target !== instance) return null
        this.waiting.delete(body.invocationId)
        if (body.ok) wait.resolve(body.value ?? null)
        else wait.reject(new Error(Errors.IntentHandlerRejected))
        return null
      }
      case 'getResult': {
        const entry = this.results.get(body.invocationId)
        if (!entry || entry.raiser !== instance) throw new Error(Errors.NoResultReturned)
        try {
          return await entry.result
        } finally {
          this.results.delete(body.invocationId)
        }
      }
    }
  }

  private current(channelId: string, contextType: string | null): Context | undefined {
    const contexts = this.last.get(channelId)
    if (!contexts) return undefined
    if (contextType) return contexts.get(contextType)
    return contexts.get('*')
  }

  /** A context on a channel: kept as its last, sent to its listeners, and to the mesh when it starts here. */
  private async deliver(
    channelId: string,
    context: Context,
    source: { appId: string; instanceId?: string },
    from: Instance | null,
    outward: boolean,
  ): Promise<void> {
    let contexts = this.last.get(channelId)
    if (!contexts) this.last.set(channelId, (contexts = new Map()))
    contexts.set(context.type, context)
    contexts.set('*', context)
    for (const instance of this.instances) {
      if (instance === from) continue
      for (const [listenerId, listener] of instance.contextListeners) {
        const onIt = listener.channelId === null ? instance.userChannel === channelId : listener.channelId === channelId
        if (!onIt) continue
        if (listener.contextType && listener.contextType !== context.type) continue
        this.push(instance, { [TAG]: 'context', listenerId, context, source })
      }
    }
    this.host.heard(context, channelId)
    if (outward) {
      const message: MeshContext = { channel: channelId, context, source }
      await this.host.publish(meshTopic(channelId), message).catch((err: unknown) => {
        console.warn('imux: a context did not reach the mesh:', (err as Error).message)
      })
    }
  }

  /** Who handles which intents: pages listening, and action scripts. */
  private handlers(intent: string | null): Map<string, IntentHandler[]> {
    const out = new Map<string, IntentHandler[]>()
    const add = (name: string, handler: IntentHandler): void => {
      if (intent !== null && name !== intent) return
      let list = out.get(name)
      if (!list) out.set(name, (list = []))
      list.push(handler)
    }
    for (const instance of this.instances) {
      for (const name of instance.intentListeners.values()) {
        add(name, { kind: 'page', appId: instance.appId, instanceId: instance.instanceId, title: instance.appId })
      }
    }
    for (const name of this.host.scriptIntents()) {
      for (const script of this.host.scriptsFor(name)) {
        add(name, { kind: 'script', appId: `imux-script/${script.id}`, title: script.name })
      }
    }
    return out
  }

  /**
   * Raises an intent: the first page that listens for it, else the first
   * script that handles it. It resolves once delivered; the result comes
   * through getResult (a page's handler may take its time).
   */
  private async raise(from: Instance, intent: string, context: Context): Promise<unknown> {
    if (!isContext(context)) throw new Error(Errors.MalformedContext)
    const source = { appId: from.appId, instanceId: from.instanceId }
    for (const instance of this.instances) {
      if (instance === from) continue
      for (const [listenerId, name] of instance.intentListeners) {
        if (name !== intent) continue
        const invocationId = crypto.randomUUID()
        const result = new Promise<unknown>((resolve, reject) => {
          this.waiting.set(invocationId, { resolve, reject, target: instance })
        })
        result.catch(() => undefined)
        this.results.set(invocationId, { raiser: from, result })
        // Whatever happens, nothing is kept past ten minutes.
        setTimeout(() => {
          this.results.delete(invocationId)
          const wait = this.waiting.get(invocationId)
          if (wait) {
            this.waiting.delete(invocationId)
            wait.reject(new Error(Errors.NoResultReturned))
          }
        }, 10 * 60_000)
        this.push(instance, { [TAG]: 'intent', listenerId, invocationId, context, source })
        return { source: { appId: instance.appId, instanceId: instance.instanceId }, intent, invocationId }
      }
    }
    const [script] = this.host.scriptsFor(intent)
    if (!script) throw new Error(Errors.NoAppsFound)
    let run: { ok: boolean; value?: unknown; error?: string }
    try {
      run = await this.host.runScript(script.id, { intent, context, source })
    } catch (err) {
      console.warn(`imux: ${intent} did not reach ${script.id}:`, (err as Error).message)
      throw new Error(Errors.IntentDeliveryFailed, { cause: err })
    }
    return {
      source: { appId: `imux-script/${script.id}` },
      intent,
      result: run.ok ? { value: run.value ?? null } : { error: Errors.IntentHandlerRejected },
    }
  }
}

function appOf(handler: IntentHandler): Record<string, unknown> {
  return { appId: handler.appId, title: handler.title, ...(handler.instanceId ? { instanceId: handler.instanceId } : {}) }
}
