import { describe, expect, it, vi } from 'vitest'

vi.mock('webextension-polyfill', () => ({ default: { runtime: {} } }))

const { ImuxSession } = await import('../src/imux/session.js')

/** A native port the test speaks for imux's host through. */
function fakeHost() {
  const sent: Record<string, unknown>[] = []
  const heard: ((m: unknown) => void)[] = []
  const gone: ((p: { error?: { message?: string } }) => void)[] = []
  const port = {
    postMessage: (m: unknown) => void sent.push(m as Record<string, unknown>),
    disconnect: () => undefined,
    onMessage: { addListener: (l: (m: unknown) => void) => void heard.push(l) },
    onDisconnect: { addListener: (l: (p: { error?: { message?: string } }) => void) => void gone.push(l) },
  }
  return {
    port,
    sent,
    say: (m: unknown) => heard.forEach((l) => l(m)),
    drop: (message: string) => gone.forEach((l) => l({ error: { message } })),
    welcome: (role = 'operator') => heard.forEach((l) => l({ welcome: { service: 1, session: '0', protocol: 0, role } })),
  }
}

describe('imux session', () => {
  it('joins with the handshake, then says hello, provides and subscribes', () => {
    const host = fakeHost()
    const session = new ImuxSession(() => host.port)
    session.provide(new Map([['info', { role: 'viewer', handler: async () => ({}) }]]))
    session.subscribe(['fdc3.context.*'])
    session.start(null, 'firefox')
    expect(host.sent[0]).toEqual({ session: null, name: 'firefox' })
    expect(session.status().state).toBe('connecting')
    host.welcome()
    expect(session.status()).toMatchObject({ state: 'on', session: '0', service: 'browser.firefox', role: 'operator' })
    expect(host.sent.slice(1)).toEqual([
      { hello: { name: 'browser.firefox', protocol: 0, capabilities: ['browser', 'fdc3'] } },
      { provide: { methods: ['browser.firefox.info'], roles: { 'browser.firefox.info': 'viewer' } } },
      { subscribe: { topics: ['fdc3.context.*'] } },
    ])
  })

  it("answers the kernel's calls by role, and audits them", async () => {
    const host = fakeHost()
    const session = new ImuxSession(() => host.port)
    session.provide(
      new Map([
        ['info', { role: 'viewer', handler: async () => ({ name: 'firefox' }) }],
        ['script.put', { role: 'operator', handler: async () => 'put' }],
      ]),
    )
    const audit: string[] = []
    session.onAudit((a) => audit.push(`${a.peer} ${a.method} ${a.status}`))
    session.start(null, 'firefox')
    host.welcome()
    host.say({ call: { id: 1, method: 'browser.firefox.info', params: {}, role: 'viewer' } })
    host.say({ call: { id: 2, method: 'browser.firefox.script.put', params: {}, role: 'viewer' } })
    host.say({ call: { id: 3, method: 'browser.chrome.info', params: {}, role: 'admin' } })
    await new Promise((r) => setTimeout(r, 0))
    const replies = host.sent
      .filter((m) => 'reply' in m)
      .map((m) => m.reply as { id: number })
      .sort((a, b) => a.id - b.id)
    expect(replies).toEqual([
      { id: 1, result: { Ok: { name: 'firefox' } } },
      { id: 2, result: { Err: 'browser.firefox.script.put needs operator, not viewer' } },
      { id: 3, result: { Err: 'no method browser.chrome.info' } },
    ])
    expect(audit).toContain('viewer browser.firefox.info ok')
  })

  it("calls the session's methods and takes their replies", async () => {
    const host = fakeHost()
    const session = new ImuxSession(() => host.port)
    session.start(null, 'chrome')
    host.welcome()
    const ok = session.call('fdc3.channels', {})
    const err = session.call('pane.kill', { pane: 1 })
    const calls = host.sent.filter((m) => 'call' in m).map((m) => m.call as { id: number; method: string })
    expect(calls.map((c) => c.method)).toEqual(['fdc3.channels', 'pane.kill'])
    // Numbers: the kernel drops a service that sends any other id.
    expect(calls.every((c) => Number.isInteger(c.id))).toBe(true)
    host.say({ reply: { id: calls[0]!.id, result: { Ok: { channels: [] } } } })
    host.say({ reply: { id: calls[1]!.id, result: { Err: 'pane.kill needs admin' } } })
    await expect(ok).resolves.toEqual({ channels: [] })
    await expect(err).rejects.toThrow('pane.kill needs admin')
  })

  it('says imux is missing rather than retrying, and retries when it went away', async () => {
    vi.useFakeTimers()
    try {
      const host = fakeHost()
      let connects = 0
      const session = new ImuxSession(() => (connects++, host.port))
      session.start(null, 'firefox')
      host.drop('Specified native messaging host not found.')
      expect(session.status().state).toBe('missing')
      vi.advanceTimersByTime(60_000)
      expect(connects).toBe(1)

      session.reconnect()
      host.welcome()
      const pending = session.call('fdc3.channels', {})
      host.drop('imux closed the connection')
      expect(session.status().state).toBe('connecting')
      const failed = expect(pending).rejects.toThrow('went away')
      vi.advanceTimersByTime(1000)
      expect(connects).toBe(3)
      await failed
    } finally {
      vi.useRealTimers()
    }
  })
})
