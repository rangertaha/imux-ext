// What a node checks of a call or an event before taking it, as imux-mesh
// does (crates/imux-mesh/src/guard.rs): made recently, and not seen before.

/** How far a message's time may be from this clock, either way. */
export const MOST_AGE_MS = 30_000

export function fresh(atMs: number, nowMs: number): string | null {
  if (!Number.isFinite(atMs) || atMs <= 0) return 'it says no time'
  if (atMs < nowMs - MOST_AGE_MS) return 'it is stale'
  if (atMs > nowMs + MOST_AGE_MS) return 'it is from the future'
  return null
}

/** Request ids seen within twice the most age: one seen again is a replay. */
export class Replays {
  private seen = new Map<string, number>()

  constructor(private readonly keepMs = 2 * MOST_AGE_MS) {}

  /** Whether `id` is new, remembering it if so. */
  first(id: Uint8Array, nowMs: number): boolean {
    this.forget(nowMs)
    const key = Array.from(id, (b) => b.toString(16).padStart(2, '0')).join('')
    if (this.seen.has(key)) return false
    this.seen.set(key, nowMs)
    return true
  }

  private forget(nowMs: number): void {
    for (const [key, at] of this.seen) {
      if (at >= nowMs - this.keepMs) break
      this.seen.delete(key)
    }
  }
}

/**
 * A token bucket: `rate` a second, up to `burst` at once (guard.rs Bucket).
 * imux gives a peer 20 calls a second, 40 at once, and five times that for
 * reads (calls made as a viewer).
 */
export class Bucket {
  private tokens: number
  private atMs = 0

  constructor(
    private readonly rate: number,
    private readonly burst: number,
  ) {
    this.tokens = burst
  }

  take(nowMs: number): boolean {
    const since = Math.max(0, nowMs - this.atMs) / 1000
    this.tokens = Math.min(this.burst, this.tokens + since * this.rate)
    this.atMs = nowMs
    if (this.tokens < 1) return false
    this.tokens -= 1
    return true
  }
}

export const RATE = 20
export const BURST = 40
export const READS = 5

/** A topic as imux-mesh takes one: words of [A-Za-z0-9_-] joined by dots. */
export function isTopic(topic: string): boolean {
  return /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(topic)
}

/** `id` made into a topic word: anything else becomes '_'. */
export function topicWord(id: string): string {
  const word = id.replace(/[^A-Za-z0-9_-]/g, '_')
  return word === '' ? '_' : word
}

export type Role = 'viewer' | 'operator' | 'admin'

const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 }

export function atLeast(role: Role, needed: Role): boolean {
  return RANK[role] >= RANK[needed]
}

export function isRole(role: string): role is Role {
  return Object.hasOwn(RANK, role)
}

/**
 * The role a call is made with: the one asked for when lower than the
 * caller's own, else its own (roles only go down; imux-mesh's guard).
 */
export function callRole(own: Role, asked: string): Role {
  if (asked === '') return own
  if (!isRole(asked)) throw new Error(`no role ${asked}`)
  return atLeast(asked, own) ? own : asked
}
