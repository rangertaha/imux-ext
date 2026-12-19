import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import { Bucket } from '../src/mesh/guard.js'
import { decodeResponse, encodeRequest, decodeRequest, encodeResponse, frame, readFramed } from '../src/mesh/wire.js'
import { MOST_INTERVAL, normalize, problems, type ScriptInput } from '../src/scripts/model.js'
import { parseTriggers } from '../src/scripts/triggers.js'
import { Conflict, Store } from '../src/scripts/store.js'
import { hold, type HeldPort } from '../src/shared/port.js'
import { DesktopAgent, type AgentHost } from '../src/fdc3/agent.js'
import { FDC3_PORT, TAG, USER_CHANNELS } from '../src/fdc3/protocol.js'

let n = 0
const freshStore = (): Promise<Store> => Store.open(`fixes-${++n}`)

describe('mesh limits', () => {
  it('gives a peer its burst, then its rate', () => {
    const b = new Bucket(20, 40)
    let taken = 0
    for (let i = 0; i < 100; i++) if (b.take(1000)) taken++
    expect(taken).toBe(40)
    expect(b.take(1000)).toBe(false)
    expect(b.take(1050)).toBe(true) // 50 ms at 20 a second is one more
    expect(b.take(1050)).toBe(false)
  })

  it('reads a large answer in many chunks, and encodes it whole', async () => {
    const result = 'x'.repeat(3 << 20)
    const bytes = frame(encodeResponse({ ok: true, result }))
    const chunks = Array.from({ length: Math.ceil(bytes.length / 16384) }, (_, i) => bytes.subarray(i * 16384, (i + 1) * 16384))
    async function* stream(): AsyncGenerator<Uint8Array> {
      yield* chunks
    }
    const started = performance.now()
    const back = decodeResponse(await readFramed(stream(), 32 << 20))
    expect(back.ok).toBe(true)
    expect(back.result.length).toBe(result.length)
    expect(performance.now() - started).toBeLessThan(2000)
    const request = { id: new Uint8Array(16).fill(7), atMs: 1_700_000_000_000, method: 'm', params: '{}', role: 'viewer' }
    expect(decodeRequest(encodeRequest(request))).toEqual(request)
  })
})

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

describe('desktop agent', () => {
  const host = (over: Partial<AgentHost> = {}): AgentHost => ({
    version: 't',
    scriptsFor: () => [],
    scriptIntents: () => [],
    runScript: async () => ({ ok: true, value: null }),
    publish: async () => undefined,
    wantTopics: () => undefined,
    heard: () => undefined,
    ...over,
  })
  let req = 0
  const ask = async (p: ReturnType<typeof fakePort>, body: object): Promise<{ ok: boolean; value?: unknown; error?: string }> => {
    const id = `r${++req}`
    p.say({ [TAG]: 'req', id, body })
    for (let i = 0; i < 50; i++) {
      const res = p.sent.find((m) => (m as { id?: string }).id === id)
      if (res) return res as { ok: boolean }
      await new Promise((r) => setTimeout(r, 0))
    }
    throw new Error('no answer')
  }
  const instrument = { type: 'fdc3.instrument', id: { ticker: 'AAPL' } }

  it('gives a listener added on a user channel its current context', async () => {
    const agent = new DesktopAgent(host())
    const a = fakePort()
    const b = fakePort({ tab: { id: 2 }, frameId: 0, url: 'https://b.example.com/' })
    agent.connected(a.port)
    agent.connected(b.port)
    await ask(a, { op: 'joinUserChannel', channelId: 'fdc3.channel.1' })
    await ask(a, { op: 'broadcast', context: instrument })
    await ask(b, { op: 'joinUserChannel', channelId: 'fdc3.channel.1' })
    await ask(b, { op: 'addContextListener', listenerId: 'L', contextType: 'fdc3.instrument', channelId: null })
    expect(b.sent).toContainEqual({ [TAG]: 'context', listenerId: 'L', context: instrument })
  })

  it('takes a context from the mesh only on its own channel', () => {
    const agent = new DesktopAgent(host())
    const a = fakePort()
    agent.connected(a.port)
    const message = { channel: 'fdc3.channel.3', context: instrument, source: { appId: 'x' } }
    agent.fromMesh(message, 'node', 'fdc3.channel.app.x')
    agent.fromMesh(null, 'node', 'fdc3.channel.3')
    expect(a.sent).toEqual([])
    expect(USER_CHANNELS.map((c) => c.id)).toContain('fdc3.channel.3')
  })

  it('resolves raiseIntent on delivery, and getResult with the result', async () => {
    const agent = new DesktopAgent(host())
    const raiser = fakePort()
    const handler = fakePort({ tab: { id: 2 }, frameId: 0, url: 'https://b.example.com/' })
    agent.connected(raiser.port)
    agent.connected(handler.port)
    await ask(handler, { op: 'addIntentListener', listenerId: 'I', intent: 'ViewChart' })
    const raised = await ask(raiser, { op: 'raiseIntent', intent: 'ViewChart', context: instrument })
    expect(raised.ok).toBe(true)
    const { invocationId } = raised.value as { invocationId: string }
    const delivered = handler.sent.find((m) => (m as Record<string, unknown>)[TAG] === 'intent')
    expect(delivered).toMatchObject({ invocationId, context: instrument })
    // Only the page it went to answers it.
    await ask(raiser, { op: 'intentResult', invocationId, ok: true, value: { type: 'forged' } })
    const pending = ask(raiser, { op: 'getResult', invocationId })
    await ask(handler, { op: 'intentResult', invocationId, ok: true, value: instrument })
    expect(await pending).toMatchObject({ ok: true, value: instrument })
  })

  it('ends an intent when the page handling it goes', async () => {
    const agent = new DesktopAgent(host())
    const raiser = fakePort()
    const handler = fakePort({ tab: { id: 2 }, frameId: 0, url: 'https://b.example.com/' })
    agent.connected(raiser.port)
    agent.connected(handler.port)
    await ask(handler, { op: 'addIntentListener', listenerId: 'I', intent: 'ViewChart' })
    const raised = await ask(raiser, { op: 'raiseIntent', intent: 'ViewChart', context: instrument })
    const pending = ask(raiser, { op: 'getResult', invocationId: (raised.value as { invocationId: string }).invocationId })
    handler.drop()
    expect(await pending).toMatchObject({ ok: false, error: 'IntentDeliveryFailed' })
  })

  it('does not choose between intents for a context, and checks the context', async () => {
    const agent = new DesktopAgent(host({ scriptIntents: () => ['A', 'B'], scriptsFor: (i) => [{ id: i.toLowerCase(), name: i }] }))
    const a = fakePort()
    agent.connected(a.port)
    expect(await ask(a, { op: 'raiseIntentForContext', context: instrument })).toMatchObject({ ok: false, error: 'ResolverUnavailable' })
    expect(await ask(a, { op: 'raiseIntentForContext', context: null })).toMatchObject({ ok: false, error: 'MalformedContext' })
  })
})
