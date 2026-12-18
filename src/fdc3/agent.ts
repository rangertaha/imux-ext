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
  runScript(id: string, params: unknown): Promise<unknown>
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
  private waiting = new Map<string, { resolve: (value: unknown) => void; reject: (err: Error) => void }>()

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
      this.wantTopics()
    })
  }

  /** A context from the mesh (a `fdc3.channel.*` event). */
  fromMesh(data: unknown, node: string): void {
    const message = data as Partial<MeshContext>
    if (typeof message?.channel !== 'string' || !isContext(message.context)) return
    const source = { appId: `${node}/${message.source?.appId ?? 'unknown'}` }
    this.deliver(message.channel, message.context, source, null, false)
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
      case 'addContextListener':
        instance.contextListeners.set(body.listenerId, {
          contextType: body.contextType ?? null,
          channelId: body.channelId ?? null,
        })
        this.wantTopics()
        // Joining an app channel's listener gets nothing old; a user channel's gets its last.
        return null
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
        const intents = this.handlers(null, body.context.type)
        const first = intents.keys().next()
        if (first.done) throw new Error(Errors.NoAppsFound)
        return this.raise(instance, first.value, body.context)
      }
      case 'findIntent': {
        const apps = this.handlers(body.intent).get(body.intent) ?? []
        if (apps.length === 0) throw new Error(Errors.NoAppsFound)
        return { intent: { name: body.intent, displayName: body.intent }, apps: apps.map(appOf) }
      }
      case 'findIntentsByContext': {
        const found = [...this.handlers(null, body.context.type)].map(([name, apps]) => ({
          intent: { name, displayName: name },
          apps: apps.map(appOf),
        }))
        if (found.length === 0) throw new Error(Errors.NoAppsFound)
        return found
      }
      case 'intentResult': {
        const wait = this.waiting.get(body.invocationId)
        if (!wait) return null
        this.waiting.delete(body.invocationId)
        if (body.ok) wait.resolve(body.value ?? null)
        else wait.reject(new Error(body.error ?? Errors.IntentHandlerRejected))
        return null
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
  private handlers(intent: string | null, _contextType?: string): Map<string, IntentHandler[]> {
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

  /** Raises an intent: the first page that listens for it, else the first script that handles it. */
  private async raise(from: Instance, intent: string, context: Context): Promise<unknown> {
    if (!isContext(context)) throw new Error(Errors.MalformedContext)
    const source = { appId: from.appId, instanceId: from.instanceId }
    for (const instance of this.instances) {
      if (instance === from) continue
      for (const [listenerId, name] of instance.intentListeners) {
        if (name !== intent) continue
        const invocationId = crypto.randomUUID()
        const result = new Promise<unknown>((resolve, reject) => {
          this.waiting.set(invocationId, { resolve, reject })
          setTimeout(() => {
            if (this.waiting.delete(invocationId)) reject(new Error(Errors.NoResultReturned))
          }, 60_000)
        })
        this.push(instance, { [TAG]: 'intent', listenerId, invocationId, context, source })
        return {
          source: { appId: instance.appId, instanceId: instance.instanceId },
          intent,
          result: await result.catch((err: Error) => ({ error: err.message })),
        }
      }
    }
    const [script] = this.host.scriptsFor(intent)
    if (!script) throw new Error(Errors.NoAppsFound)
    const value = await this.host.runScript(script.id, { intent, context, source })
    return { source: { appId: `imux-script/${script.id}` }, intent, result: value }
  }
}

function appOf(handler: IntentHandler): Record<string, unknown> {
  return { appId: handler.appId, title: handler.title, ...(handler.instanceId ? { instanceId: handler.instanceId } : {}) }
}
