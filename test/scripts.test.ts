import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import { Conflict, Invalid, Store } from '../src/scripts/store.js'
import { matches, problems, normalize, slug } from '../src/scripts/model.js'
import { formatTriggers, parseTriggers } from '../src/scripts/triggers.js'

let n = 0
const fresh = (): Promise<Store> => Store.open(`test-${++n}`)

describe('scripts', () => {
  it('makes ids from names', () => {
    expect(slug('Fill the Login form!')).toBe('fill-the-login-form')
    expect(slug('***')).toBe('script')
  })

  it('matches URLs by regular expression', () => {
    expect(matches({ urls: ['^https://example\\.com/'] }, 'https://example.com/a')).toBe(true)
    expect(matches({ urls: ['^https://example\\.com/'] }, 'https://evil.com/?https://example.com/')).toBe(false)
    expect(matches({ urls: ['('] }, 'x')).toBe(false)
  })

  it('says what is wrong', () => {
    const s = normalize({ name: 'x', kind: 'emitter', urls: ['('] })
    expect(problems(s).join(' ')).toMatch(/URL pattern/)
    expect(problems(s).join(' ')).toMatch(/needs a trigger/)
  })

  it('reads and writes triggers', () => {
    const text = 'load\ninterval 1000\nmutation .price\nevent imux:build.done'
    const { triggers, errors } = parseTriggers(text)
    expect(errors).toEqual([])
    expect(formatTriggers(triggers)).toBe(text)
    expect(parseTriggers('interval 10\nbogus').errors).toHaveLength(2)
  })

  it('keeps versions and refuses a stale write', async () => {
    const store = await fresh()
    const a = await store.put({ name: 'Login', urls: ['.'], code: 'return 1' }, 'local', 0)
    expect(a.version).toBe(1)
    const b = await store.put({ id: 'login', name: 'Login', code: 'return 2' }, 'laptop', 1)
    expect(b.version).toBe(2)
    expect(b.updatedBy).toBe('laptop')
    expect(b.urls).toEqual(['.'])
    await expect(store.put({ id: 'login', name: 'Login', code: 'return 3' }, 'local', 1)).rejects.toBeInstanceOf(Conflict)
    expect((await store.versions('login')).map((v) => v.code)).toEqual(['return 2', 'return 1'])
    await expect(store.put({ name: 'Bad', urls: [] }, 'local')).rejects.toBeInstanceOf(Invalid)
    expect(await store.delete('login', 'local')).toBe(true)
    expect(await store.list()).toEqual([])
    expect(await store.versions('login')).toEqual([])
  })

  it('tells listeners of changes', async () => {
    const store = await fresh()
    const seen: string[] = []
    store.onChange((c) => seen.push(c.kind))
    await store.put({ name: 'A', urls: ['.'] }, 'local')
    await store.delete('a', 'local')
    expect(seen).toEqual(['put', 'delete'])
  })
})
