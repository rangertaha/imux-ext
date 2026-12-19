import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import { MOST_INTERVAL, normalize, problems, type ScriptInput } from '../src/scripts/model.js'
import { parseTriggers } from '../src/scripts/triggers.js'
import { Conflict, Store } from '../src/scripts/store.js'
import { hold, type HeldPort } from '../src/shared/port.js'
import { DesktopAgent, type AgentHost } from '../src/fdc3/agent.js'
import { FDC3_PORT, TAG } from '../src/fdc3/protocol.js'

let n = 0
const freshStore = (): Promise<Store> => Store.open(`fixes-${++n}`)

describe('script input', () => {
  const bad = (input: Record<string, unknown>): string[] => problems(normalize({ name: 'x', urls: ['^https://a/'], ...input } as ScriptInput))

  it('refuses wrong types rather than taking them apart', () => {
    expect(bad({ urls: 'abc' }).join(' ')).toMatch(/list of text/)
    expect(bad({ enabled: 'false' }).join(' ')).toMatch(/true or false/)
    expect(bad({ code: 5 }).join(' ')).toMatch(/code is text/)
    expect(bad({ emitTo: { topic: 3 } }).join(' ')).toMatch(/emitTo.topic/)
  })

  it('checks triggers without throwing', () => {
    expect(bad({ kind: 'emitter', triggers: [{ on: 'mutation' }] }).join(' ')).toMatch(/needs a selector/)
    expect(bad({ kind: 'emitter', triggers: [{ on: 'bogus' }] }).join(' ')).toMatch(/no trigger/)
    expect(bad({ kind: 'emitter', triggers: [{ on: 'interval', ms: Infinity }] }).join(' ')).toMatch(/interval/)
    expect(bad({ kind: 'emitter', triggers: [{ on: 'interval', ms: MOST_INTERVAL + 1 }] }).join(' ')).toMatch(/interval/)
    expect(bad({ kind: 'emitter', triggers: [{ on: 'interval', ms: 1000 }] })).toEqual([])
    expect(parseTriggers('interval 3000000000').errors).toHaveLength(1)
  })

  it('keeps only a script its own fields', () => {
    const s = normalize({ name: 'x', urls: ['^a'], version: 99, extra: 1 } as unknown as ScriptInput)
    expect(s.version).toBe(0)
    expect('extra' in s).toBe(false)
  })
})

describe('store', () => {
  it('goes on from a deleted script its version, so a stale write is refused', async () => {
    const store = await freshStore()
    const one = await store.put({ name: 'Foo', urls: ['^a'] }, 'local')
    expect(one.version).toBe(1)
    await store.delete('foo', 'local')
    const again = await store.put({ name: 'Foo', urls: ['^b'] }, 'local', 0)
    expect(again.version).toBe(2)
    await expect(store.put({ name: 'Foo', urls: ['^c'] }, 'node', 1)).rejects.toBeInstanceOf(Conflict)
  })
})

/** A port as the browser gives one, driven by the test. */
function fakePort(sender: HeldPort['sender'] = { tab: { id: 1 }, frameId: 0, url: 'https://app.example.com/' }) {
  const onMessage: ((m: unknown) => void)[] = []
  const onDisconnect: (() => void)[] = []
  const sent: unknown[] = []
  const port: HeldPort = {
    name: FDC3_PORT,
    sender,
    postMessage: (m) => void sent.push(m),
    onMessage: { addListener: (l) => void onMessage.push(l) },
    onDisconnect: { addListener: (l) => void onDisconnect.push(l) },
    disconnect: () => undefined,
  }
  return {
    port,
    sent,
    say: (m: unknown) => onMessage.forEach((l) => l(m)),
    drop: () => onDisconnect.forEach((l) => l()),
  }
}

describe('held ports', () => {
  it('keeps what comes before a listener, in order', () => {
    const p = fakePort()
    const held = hold(p.port)
    p.say(1)
    p.say(2)
    const got: unknown[] = []
    held.onMessage.addListener((m) => got.push(m))
    p.say(3)
    expect(got).toEqual([1, 2, 3])
  })

  it('tells of a disconnect that came first', async () => {
    const p = fakePort()
    const held = hold(p.port)
    p.drop()
    let told = false
    held.onDisconnect.addListener(() => (told = true))
    await Promise.resolve()
    expect(told).toBe(true)
  })
})

/**
 * The session's FDC3 as the kernel keeps it (docs/extending.md): channels,
 * their last contexts, handlers by app, raises and their results, telling
 * the agent what the session publishes on its topics.
 */
function fakeSession() {
  const channels = [{ id: 'red', name: 'Red', colour: '#ff0000' }, { id: 'blue', name: 'Blue' }]
  const last = new Map<string, Record<string, unknown>>()
  const handlers: { app: string; intent: string }[] = []
  const raised = new Map<string, { done: boolean; result?: unknown }>()
  const calls: [string, Record<string, unknown>][] = []
  let raises = 0
  let agent: DesktopAgent | null = null
  const call = async (method: string, params: unknown): Promise<unknown> => {
    const p = params as Record<string, unknown>
    calls.push([method, p])
    switch (method) {
      case 'fdc3.channels':
        return { channels }
      case 'fdc3.broadcast': {
        const context = p.context as Record<string, unknown>
        last.set(p.channel as string, context)
        queueMicrotask(() => agent?.fromSession(`fdc3.context.${p.channel as string}`, { channel: p.channel, context, from: null }))
        return {}
      }
      case 'fdc3.context':
        return { context: last.get(p.channel as string) ?? null }
      case 'fdc3.intent.add':
        handlers.push({ app: p.app as string, intent: p.intent as string })
        return {}
      case 'fdc3.intent.remove':
        for (let i = handlers.length - 1; i >= 0; i--) {
          if (handlers[i]!.app === p.app && (p.intent === undefined || handlers[i]!.intent === p.intent)) handlers.splice(i, 1)
        }
        return {}
      case 'fdc3.intents':
        return { handlers: handlers.filter((h) => p.intent === undefined || h.intent === p.intent), intents: [...new Set(handlers.map((h) => h.intent))] }
      case 'fdc3.raise': {
        const found = handlers.filter((h) => h.intent === p.intent)
        if (found.length === 0) throw new Error(`no handler for ${p.intent as string}`)
        const id = String(++raises)
        raised.set(id, { done: false })
        const app = found[0]!.app
        queueMicrotask(() => agent?.fromSession(`fdc3.app.${app}`, { kind: 'intent', id, intent: p.intent, context: p.context, from: 3 }))
        return { id, handler: { app } }
      }
      case 'fdc3.result':
        raised.set(String(p.id), { done: true, result: p.result })
        return {}
      case 'fdc3.raised':
        return raised.get(String(p.id)) ?? { done: false }
    }
    throw new Error(`no method ${method}`)
  }
  return { call, calls, handlers, attach: (a: DesktopAgent) => (agent = a) }
}

describe('desktop agent', () => {
  const host = (session: ReturnType<typeof fakeSession>, over: Partial<AgentHost> = {}): AgentHost => ({
    version: 't',
    service: () => 'browser.firefox',
    call: session.call,
    scriptFor: () => undefined,
    scriptIntents: () => [],
    runScript: async () => ({ ok: true, value: null }),
    heard: () => undefined,
    ...over,
  })
  const agentWith = (over: Partial<AgentHost> = {}) => {
    const session = fakeSession()
    const agent = new DesktopAgent(host(session, over))
    session.attach(agent)
    return { agent, session }
  }
  let req = 0
  const ask = async (p: ReturnType<typeof fakePort>, body: object): Promise<{ ok: boolean; value?: unknown; error?: string }> => {
    const id = `r${++req}`
    p.say({ [TAG]: 'req', id, body })
    for (let i = 0; i < 400; i++) {
      const res = p.sent.find((m) => (m as { id?: string }).id === id)
      if (res) return res as { ok: boolean }
      await new Promise((r) => setTimeout(r, 5))
    }
    throw new Error('no answer')
  }
  const settle = () => new Promise((r) => setTimeout(r, 0))
  const instrument = { type: 'fdc3.instrument', id: { ticker: 'AAPL' } }
  const pageB = { tab: { id: 2 }, frameId: 0, url: 'https://b.example.com/' }

  it("offers the session's channels, and gives a listener its channel's current context", async () => {
    const { agent } = agentWith()
    const a = fakePort()
    const b = fakePort(pageB)
    agent.connected(a.port)
    agent.connected(b.port)
    const channels = await ask(a, { op: 'getUserChannels' })
    expect(channels.value).toMatchObject([{ id: 'red', type: 'user', displayMetadata: { name: 'Red', color: '#ff0000' } }, { id: 'blue' }])
    await ask(a, { op: 'joinUserChannel', channelId: 'red' })
    await ask(a, { op: 'broadcast', context: instrument })
    await ask(b, { op: 'joinUserChannel', channelId: 'red' })
    await ask(b, { op: 'addContextListener', listenerId: 'L', contextType: 'fdc3.instrument', channelId: null })
    expect(b.sent).toContainEqual({ [TAG]: 'context', listenerId: 'L', context: instrument })
    expect(await ask(a, { op: 'joinUserChannel', channelId: 'green' })).toMatchObject({ ok: false, error: 'NoChannelFound' })
  })

  it('hears a broadcast from the session on the channel it is on, but not its own back', async () => {
    const { agent } = agentWith()
    const a = fakePort()
    const b = fakePort(pageB)
    agent.connected(a.port)
    agent.connected(b.port)
    for (const p of [a, b]) {
      await ask(p, { op: 'joinUserChannel', channelId: 'red' })
      await ask(p, { op: 'addContextListener', listenerId: 'L', contextType: null, channelId: null })
    }
    await ask(a, { op: 'broadcast', context: instrument })
    await settle()
    const contexts = (p: ReturnType<typeof fakePort>) => p.sent.filter((m) => (m as Record<string, unknown>)[TAG] === 'context')
    expect(contexts(a)).toEqual([])
    expect(contexts(b)).toHaveLength(1)
    // A pane's broadcast on another channel: neither hears it.
    agent.fromSession('fdc3.context.blue', { channel: 'blue', context: instrument, from: 4 })
    agent.fromSession('fdc3.context.red', { channel: 'red', context: { nope: 1 } })
    expect(contexts(b)).toHaveLength(1)
  })

  it("raises through the session to a page's listener, and gives the result", async () => {
    const { agent, session } = agentWith()
    const raiser = fakePort()
    const handler = fakePort(pageB)
    agent.connected(raiser.port)
    agent.connected(handler.port)
    await ask(handler, { op: 'addIntentListener', listenerId: 'I', intent: 'ViewChart' })
    expect(session.handlers).toEqual([{ app: 'browser.firefox.t2_0', intent: 'ViewChart' }])
    const raised = await ask(raiser, { op: 'raiseIntent', intent: 'ViewChart', context: instrument })
    expect(raised).toMatchObject({ ok: true, value: { intent: 'ViewChart', source: { appId: 'browser.firefox.t2_0' } } })
    const { invocationId } = raised.value as { invocationId: string }
    await settle()
    expect(handler.sent.find((m) => (m as Record<string, unknown>)[TAG] === 'intent')).toMatchObject({ invocationId, context: instrument })
    const pending = ask(raiser, { op: 'getResult', invocationId })
    await ask(handler, { op: 'intentResult', invocationId, ok: true, value: instrument })
    expect(await pending).toMatchObject({ ok: true, value: instrument })
  })

  it('takes away a page its handlers when it goes, and stale ones when it joins', async () => {
    const { agent, session } = agentWith()
    session.handlers.push({ app: 'browser.firefox.t9_0', intent: 'Old' }, { app: 'pane-app', intent: 'Keep' })
    await agent.joined()
    expect(session.handlers).toEqual([{ app: 'pane-app', intent: 'Keep' }])
    const handler = fakePort(pageB)
    agent.connected(handler.port)
    await ask(handler, { op: 'addIntentListener', listenerId: 'I', intent: 'ViewChart' })
    handler.drop()
    await settle()
    expect(session.handlers).toEqual([{ app: 'pane-app', intent: 'Keep' }])
  })

  it("runs an action script for an intent raised to the browser's own app", async () => {
    const ran: unknown[] = []
    const { agent, session } = agentWith({
      scriptIntents: () => ['ViewQuote'],
      scriptFor: (i) => (i === 'ViewQuote' ? { id: 'quote', name: 'Quote' } : undefined),
      runScript: async (id, params) => (ran.push([id, params]), { ok: true, value: { price: 1 } }),
    })
    await agent.syncScriptIntents()
    expect(session.handlers).toEqual([{ app: 'browser.firefox', intent: 'ViewQuote' }])
    const a = fakePort()
    agent.connected(a.port)
    const raised = await ask(a, { op: 'raiseIntent', intent: 'ViewQuote', context: instrument })
    const result = await ask(a, { op: 'getResult', invocationId: (raised.value as { invocationId: string }).invocationId })
    expect(result).toMatchObject({ ok: true, value: { price: 1 } })
    expect(ran).toMatchObject([['quote', { intent: 'ViewQuote', context: instrument }]])
  })

  it('does not choose between intents for a context, and checks the context', async () => {
    const { agent, session } = agentWith()
    session.handlers.push({ app: 'x', intent: 'A' }, { app: 'y', intent: 'B' })
    const a = fakePort()
    agent.connected(a.port)
    expect(await ask(a, { op: 'raiseIntentForContext', context: instrument })).toMatchObject({ ok: false, error: 'ResolverUnavailable' })
    expect(await ask(a, { op: 'raiseIntentForContext', context: null })).toMatchObject({ ok: false, error: 'MalformedContext' })
    expect(await ask(a, { op: 'raiseIntent', intent: 'Nobody', context: instrument })).toMatchObject({ ok: false, error: 'NoAppsFound' })
  })
})
