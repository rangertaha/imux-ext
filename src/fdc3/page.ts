// `window.fdc3` in a page (the page's own world): the FDC3 2.x DesktopAgent
// API, each call passed to the background's agent through the relay. Apps
// find it as FDC3 says a preloaded agent is found: `window.fdc3` and the
// `fdc3Ready` event (getAgent() looks there first).

import { Errors, TAG, type ChannelInfo, type Context, type Op, type Push } from './protocol.js'

type ContextHandler = (context: Context, metadata?: { source?: unknown }) => void
type IntentHandler = (context: Context, metadata?: { source?: unknown }) => unknown

interface Listener {
  unsubscribe(): Promise<void>
}

;(() => {
  const w = window as unknown as { fdc3?: unknown }
  if (w.fdc3) return

  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  // Each listener with what it was added with: given again after a reset.
  const contextHandlers = new Map<string, { handler: ContextHandler; contextType: string | null; channelId: string | null }>()
  const intentHandlers = new Map<string, { handler: IntentHandler; intent: string }>()
  const channelChanged = new Set<(channel: ChannelInfo | null) => void>()
  let joined: string | null = null
  const target = location.origin === 'null' ? '*' : location.origin

  // crypto.randomUUID is for secure pages only; plain-http intranet apps are FDC3's too.
  const uid = (): string => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')

  const call = (body: Op): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = uid()
      pending.set(id, { resolve, reject })
      window.postMessage({ [TAG]: 'req', id, body }, target)
    })

  /** A channel returned by an intent's handler, as it goes to the raiser. */
  const CHANNEL_RESULT = 'imux.channelResult'
  const isChannel = (value: unknown): value is ChannelInfo & { broadcast: unknown } =>
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { broadcast?: unknown }).broadcast === 'function' &&
    typeof (value as ChannelInfo).id === 'string' &&
    ['user', 'app', 'private'].includes((value as ChannelInfo).type)

  window.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== window) return
    const message = event.data as Push | undefined
    if (!message || typeof message !== 'object' || !(TAG in message)) return
    switch (message[TAG]) {
      case 'res': {
        const wait = pending.get(message.id)
        if (!wait) return
        pending.delete(message.id)
        if (message.ok) wait.resolve(message.value)
        else wait.reject(new Error(message.error))
        break
      }
      case 'context':
        contextHandlers.get(message.listenerId)?.handler(message.context, { source: message.source })
        break
      case 'intent': {
        const handler = intentHandlers.get(message.listenerId)?.handler
        const reply = (ok: boolean, value?: unknown, error?: string): void =>
          void call({ op: 'intentResult', invocationId: message.invocationId, ok, value, ...(error ? { error } : {}) }).catch(() => undefined)
        if (!handler) return reply(false, undefined, Errors.IntentDeliveryFailed)
        Promise.resolve()
          .then(() => handler(message.context, { source: message.source }))
          .then(
            // A context goes as it is; a channel as what it is, for the raiser to use.
            (value) => {
              if (isChannel(value)) {
                const { id, type, displayMetadata } = value
                return reply(true, { type: CHANNEL_RESULT, channel: { id, type, ...(displayMetadata ? { displayMetadata } : {}) } })
              }
              return reply(true, value ?? null)
            },
            () => reply(false, undefined, Errors.IntentHandlerRejected),
          )
        break
      }
      case 'channel':
        joined = message.channel?.id ?? null
        for (const listener of channelChanged) listener(message.channel)
        break
      case 'reset': {
        // The agent started again: calls in flight are lost, listeners and the channel are given anew.
        for (const wait of pending.values()) wait.reject(new Error('the desktop agent restarted: try again'))
        pending.clear()
        const again = (body: Op): void => void call(body).catch(() => undefined)
        for (const [listenerId, l] of contextHandlers) again({ op: 'addContextListener', listenerId, contextType: l.contextType, channelId: l.channelId })
        for (const [listenerId, l] of intentHandlers) again({ op: 'addIntentListener', listenerId, intent: l.intent })
        if (joined) again({ op: 'joinUserChannel', channelId: joined })
        break
      }
    }
  })

  const listener = (id: string, forget: () => void): Listener => ({
    async unsubscribe() {
      forget()
      await call({ op: 'removeListener', listenerId: id })
    },
  })

  function addContextListener(channelId: string | null, a: string | null | ContextHandler, b?: ContextHandler): Promise<Listener> {
    const contextType = typeof a === 'function' ? null : a
    const handler = (typeof a === 'function' ? a : b) as ContextHandler
    const listenerId = uid()
    contextHandlers.set(listenerId, { handler, contextType, channelId })
    return call({ op: 'addContextListener', listenerId, contextType, channelId }).then(() =>
      listener(listenerId, () => contextHandlers.delete(listenerId)),
    )
  }

  function channel(info: ChannelInfo): Record<string, unknown> {
    return {
      ...info,
      broadcast: (context: Context) => call({ op: 'broadcast', context, channelId: info.id }).then(() => undefined),
      getCurrentContext: (contextType?: string) => call({ op: 'getCurrentContext', channelId: info.id, contextType: contextType ?? null }),
      addContextListener: (a: string | null | ContextHandler, b?: ContextHandler) => addContextListener(info.id, a, b),
    }
  }

  /** A handler's result as the raiser gets it: a context, a channel, or nothing. */
  const asResult = (value: unknown): unknown => {
    if (value === null || value === undefined) return undefined
    const marked = value as { type?: unknown; channel?: ChannelInfo }
    if (marked.type === CHANNEL_RESULT && marked.channel) return channel(marked.channel)
    return value
  }

  const resolution = (value: unknown): Record<string, unknown> => {
    const r = value as { source: unknown; intent: string; invocationId?: string; result?: { value?: unknown; error?: string } }
    return {
      source: r.source,
      intent: r.intent,
      getResult: async () => {
        // A page's handler: asked for when wanted. A script's: here already.
        if (r.invocationId) return asResult(await call({ op: 'getResult', invocationId: r.invocationId }))
        if (r.result?.error) throw new Error(r.result.error)
        return asResult(r.result?.value)
      },
    }
  }

  const fdc3 = {
    getInfo: () => call({ op: 'getInfo' }),
    broadcast: (context: Context) => call({ op: 'broadcast', context }).then(() => undefined),
    addContextListener: (a: string | null | ContextHandler, b?: ContextHandler) => addContextListener(null, a, b),
    addIntentListener(intent: string, handler: IntentHandler): Promise<Listener> {
      const listenerId = uid()
      intentHandlers.set(listenerId, { handler, intent })
      return call({ op: 'addIntentListener', listenerId, intent }).then(() =>
        listener(listenerId, () => intentHandlers.delete(listenerId)),
      )
    },
    raiseIntent: (intent: string, context: Context) => call({ op: 'raiseIntent', intent, context }).then(resolution),
    raiseIntentForContext: (context: Context) => call({ op: 'raiseIntentForContext', context }).then(resolution),
    findIntent: (intent: string, context?: Context, resultType?: string) =>
      call({ op: 'findIntent', intent, ...(context ? { context } : {}), ...(resultType ? { resultType } : {}) }),
    findIntentsByContext: (context: Context, resultType?: string) =>
      call({ op: 'findIntentsByContext', context, ...(resultType ? { resultType } : {}) }),
    getUserChannels: () => call({ op: 'getUserChannels' }).then((list) => (list as ChannelInfo[]).map(channel)),
    getSystemChannels: () => fdc3.getUserChannels(),
    joinUserChannel: (channelId: string) => call({ op: 'joinUserChannel', channelId }).then(() => undefined),
    joinChannel: (channelId: string) => fdc3.joinUserChannel(channelId),
    leaveCurrentChannel: () => call({ op: 'leaveCurrentChannel' }).then(() => undefined),
    getCurrentChannel: () => call({ op: 'getCurrentChannel' }).then((info) => (info ? channel(info as ChannelInfo) : null)),
    getOrCreateChannel: (channelId: string) => call({ op: 'getOrCreateChannel', channelId }).then((info) => channel(info as ChannelInfo)),
    addEventListener(type: string | null, handler: (event: { type: string; details: unknown }) => void): Promise<Listener> {
      const wrapped = (info: ChannelInfo | null): void => handler({ type: 'userChannelChanged', details: { currentChannelId: info?.id ?? null } })
      if (type !== null && type !== 'userChannelChanged') return Promise.reject(new Error(Errors.NotImplemented))
      channelChanged.add(wrapped)
      return Promise.resolve({ unsubscribe: async () => void channelChanged.delete(wrapped) })
    },
    open: () => Promise.reject(new Error(Errors.NotImplemented)),
    findInstances: () => Promise.reject(new Error(Errors.NotImplemented)),
    createPrivateChannel: () => Promise.reject(new Error(Errors.NotImplemented)),
    getAppMetadata: () => Promise.reject(new Error(Errors.NotImplemented)),
  }

  Object.defineProperty(window, 'fdc3', { value: Object.freeze(fdc3), configurable: false, writable: false })
  window.dispatchEvent(new Event('fdc3Ready'))
})()
