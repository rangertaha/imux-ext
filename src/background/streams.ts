// Named streams: what emitters send to `stream`, kept for imux to read
// (`browser.stream.read`), the newest few hundred of each.

export interface StreamEntry {
  seq: number
  atMs: number
  script: string
  url: string
  data: unknown
}

export const KEEP = 1000

export class Streams {
  private streams = new Map<string, StreamEntry[]>()
  private seq = 0

  push(name: string, entry: Omit<StreamEntry, 'seq'>): StreamEntry {
    let list = this.streams.get(name)
    if (!list) this.streams.set(name, (list = []))
    const full = { ...entry, seq: ++this.seq }
    list.push(full)
    if (list.length > KEEP) list.splice(0, list.length - KEEP)
    return full
  }

  /** Entries after `since`, oldest first. */
  read(name: string, since = 0, limit = 500): { entries: StreamEntry[]; last: number } {
    const list = this.streams.get(name) ?? []
    const entries = list.filter((e) => e.seq > since).slice(0, Math.max(1, Math.min(limit, KEEP)))
    return { entries, last: entries.at(-1)?.seq ?? since }
  }

  list(): { name: string; count: number; last: number }[] {
    return [...this.streams].map(([name, list]) => ({ name, count: list.length, last: list.at(-1)?.seq ?? 0 }))
  }
}
