// Scripts and their past versions, in IndexedDB; also the extension's few
// other records (its mesh key).

import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import { normalize, problems, type Script, type ScriptInput, type ScriptVersion } from './model.js'

interface Schema extends DBSchema {
  scripts: { key: string; value: Script }
  versions: { key: [string, number]; value: ScriptVersion; indexes: { byScript: string } }
  kv: { key: string; value: unknown }
}

/** How many past versions are kept of each script. */
export const KEEP_VERSIONS = 50

export class Conflict extends Error {
  constructor(
    readonly current: Script,
    expected: number,
  ) {
    super(`${current.id} is at version ${current.version}, not ${expected}: read it again`)
  }
}

export class Invalid extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join('; '))
  }
}

export type Change =
  | { kind: 'put'; script: Script }
  | { kind: 'delete'; id: string; by: string }

/** Where the version a deleted script had is kept. */
const goneKey = (id: string): string => `gone:${id}`

export class Store {
  private listeners = new Set<(change: Change) => void>()

  private constructor(private readonly db: IDBPDatabase<Schema>) {}

  static async open(name = 'imux-ext'): Promise<Store> {
    const db = await openDB<Schema>(name, 1, {
      upgrade(db) {
        db.createObjectStore('scripts', { keyPath: 'id' })
        const versions = db.createObjectStore('versions', { keyPath: ['id', 'version'] })
        versions.createIndex('byScript', 'id')
        db.createObjectStore('kv')
      },
    })
    return new Store(db)
  }

  onChange(listener: (change: Change) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async list(): Promise<Script[]> {
    const all = await this.db.getAll('scripts')
    return all.sort((a, b) => a.name.localeCompare(b.name))
  }

  async get(id: string): Promise<Script | undefined> {
    return this.db.get('scripts', id)
  }

  /**
   * Makes or changes a script. With `expected`, refuses unless the script is
   * at that version (0 for one that must be new): neither side overwrites the
   * other unseen.
   */
  async put(input: ScriptInput, by: string, expected?: number): Promise<Script> {
    const tx = this.db.transaction(['scripts', 'versions', 'kv'], 'readwrite')
    const scripts = tx.objectStore('scripts')
    const id = input.id ?? normalize(input).id
    const previous = await scripts.get(id)
    // A script made again after a delete goes on from the deleted one's
    // version: a write made against the old one is then refused, not taken.
    const gone = previous ? 0 : (((await tx.objectStore('kv').get(goneKey(id))) as number | undefined) ?? 0)
    if (expected !== undefined && (previous?.version ?? 0) !== expected) {
      tx.abort()
      await tx.done.catch(() => undefined)
      if (previous) throw new Conflict(previous, expected)
      throw new Error(`${id} does not exist (expected version ${expected})`)
    }
    const script = normalize({ ...input, id }, previous)
    const wrong = problems(script)
    if (wrong.length > 0) {
      tx.abort()
      await tx.done.catch(() => undefined)
      throw new Invalid(wrong)
    }
    script.version = (previous?.version ?? gone) + 1
    script.updatedAt = Date.now()
    script.updatedBy = by
    await scripts.put(script)
    const versions = tx.objectStore('versions')
    await versions.put({ id, version: script.version, code: script.code, at: script.updatedAt, by })
    const old = script.version - KEEP_VERSIONS
    if (old > 0) await versions.delete(IDBKeyRange.bound([id, 0], [id, old]))
    await tx.done
    this.emit({ kind: 'put', script })
    return script
  }

  async delete(id: string, by: string): Promise<boolean> {
    const tx = this.db.transaction(['scripts', 'versions', 'kv'], 'readwrite')
    const was = await tx.objectStore('scripts').get(id)
    const had = was !== undefined
    if (was) await tx.objectStore('kv').put(was.version, goneKey(id))
    await tx.objectStore('scripts').delete(id)
    await tx.objectStore('versions').delete(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]))
    await tx.done
    if (had) this.emit({ kind: 'delete', id, by })
    return had
  }

  async versions(id: string): Promise<ScriptVersion[]> {
    const all = await this.db.getAllFromIndex('versions', 'byScript', id)
    return all.sort((a, b) => b.version - a.version)
  }

  async kvGet<T>(key: string): Promise<T | undefined> {
    return (await this.db.get('kv', key)) as T | undefined
  }

  async kvSet(key: string, value: unknown): Promise<void> {
    await this.db.put('kv', value, key)
  }

  close(): void {
    this.db.close()
  }

  private emit(change: Change): void {
    for (const listener of this.listeners) {
      try {
        listener(change)
      } catch (err) {
        console.error('imux: a store listener failed', err)
      }
    }
  }
}
