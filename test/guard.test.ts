import { describe, expect, it } from 'vitest'
import { Replays, atLeast, callRole, fresh, isTopic, topicWord } from '../src/mesh/guard.js'
import { meshTopic } from '../src/fdc3/agent.js'

describe('guard', () => {
  it('takes messages within 30 s either way', () => {
    expect(fresh(1000_000, 1000_000 + 30_000)).toBeNull()
    expect(fresh(1000_000, 1000_000 + 30_001)).toMatch(/stale/)
    expect(fresh(1000_000 + 30_001, 1000_000)).toMatch(/future/)
    expect(fresh(0, 1)).toMatch(/no time/)
  })

  it('refuses a replay and forgets old ids', () => {
    const replays = new Replays(1000)
    const id = new Uint8Array(16).fill(1)
    expect(replays.first(id, 0)).toBe(true)
    expect(replays.first(id, 500)).toBe(false)
    expect(replays.first(id, 2000)).toBe(true)
  })

  it('knows topics as imux does', () => {
    expect(isTopic('build.done')).toBe(true)
    expect(isTopic('fdc3.channel.1')).toBe(true)
    expect(isTopic('build.*')).toBe(false)
    expect(isTopic('a..b')).toBe(false)
    expect(isTopic('')).toBe(false)
    expect(topicWord('my channel/1')).toBe('my_channel_1')
  })

  it('lowers the role of a call, never raises it', () => {
    expect(callRole('viewer', 'admin')).toBe('viewer')
    expect(callRole('operator', 'viewer')).toBe('viewer')
    expect(callRole('operator', '')).toBe('operator')
    expect(() => callRole('operator', 'root')).toThrow(/no role/)
    expect(() => callRole('operator', 'toString')).toThrow(/no role/)
  })

  it('ranks roles', () => {
    expect(atLeast('operator', 'viewer')).toBe(true)
    expect(atLeast('viewer', 'operator')).toBe(false)
  })

  it('makes FDC3 channels mesh topics', () => {
    expect(meshTopic('fdc3.channel.1')).toBe('fdc3.channel.1')
    expect(meshTopic('Trades / EU')).toBe('fdc3.channel.app.Trades___EU')
    expect(isTopic(meshTopic('Trades / EU'))).toBe(true)
  })
})
