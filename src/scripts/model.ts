// Scripts: JavaScript run in pages whose URL matches, kept in the browser's
// database, edited here or from imux.

export type ScriptKind = 'action' | 'emitter'

/** When an emitter runs (an action runs when asked). */
export type Trigger =
  | { on: 'load' }
  | { on: 'url' }
  | { on: 'mutation'; selector: string }
  | { on: 'interval'; ms: number }
  /** A browser event (`tabs.activated`), a session topic (`imux:build.done`) or an FDC3 context type (`fdc3:fdc3.instrument`). */
  | { on: 'event'; name: string }

/** Where an emitter's data goes. */
export interface Destination {
  /** An FDC3 channel (a user channel's id, or an app channel's). */
  fdc3Channel?: string
  /** The FDC3 context type the data is sent as, when it has no `type`. */
  contextType?: string
  /** A session topic, published as `topic` (in the session; imux's mesh `share` carries it further). */
  topic?: string
  /** A named stream: kept for imux to read with `browser.stream.read`. */
  stream?: string
}

export interface Script {
  id: string
  name: string
  description: string
  kind: ScriptKind
  /** Regular expressions (their source); a page runs it when its URL matches one. */
  urls: string[]
  triggers: Trigger[]
  /** FDC3 intents an action handles (`ViewChart`). */
  intents: string[]
  emitTo: Destination
  code: string
  enabled: boolean
  version: number
  updatedAt: number
  /** Who changed it last: `local`, or the caller through imux (its role). */
  updatedBy: string
}

export interface ScriptVersion {
  id: string
  version: number
  code: string
  at: number
  by: string
}

export type ScriptInput = Partial<Omit<Script, 'version' | 'updatedAt' | 'updatedBy'>> & {
  name: string
}

const ID = /^[a-z0-9][a-z0-9_-]{0,63}$/

/** The least and most an interval trigger waits: browsers take a timer's delay as 32 bits. */
export const LEAST_INTERVAL = 250
export const MOST_INTERVAL = 2 ** 31 - 1

const isString = (v: unknown): v is string => typeof v === 'string'
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(isString)

/** An id made from a name: `Fill login form` → `fill-login-form`. */
export function slug(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return s === '' ? 'script' : s
}

/** What is wrong with a trigger, if anything (it may have come from anywhere). */
export function triggerProblem(t: unknown): string | null {
  if (typeof t !== 'object' || t === null) return 'a trigger is an object'
  const { on, ms, selector, name } = t as Record<string, unknown>
  switch (on) {
    case 'load':
    case 'url':
      return null
    case 'interval':
      return typeof ms === 'number' && Number.isInteger(ms) && ms >= LEAST_INTERVAL && ms <= MOST_INTERVAL
        ? null
        : `an interval is a whole number of ms, ${LEAST_INTERVAL} to ${MOST_INTERVAL}`
    case 'mutation':
      return isString(selector) && selector.trim() !== '' ? null : 'a mutation trigger needs a selector'
    case 'event':
      return isString(name) && name.trim() !== '' ? null : 'an event trigger needs a name'
    default:
      return `no trigger ${JSON.stringify(on)} (load, url, interval, mutation, event)`
  }
}

/** What is wrong with a script, if anything. */
export function problems(script: Script): string[] {
  const out: string[] = []
  const s = script as unknown as Record<string, unknown>
  if (!isString(s['id']) || !ID.test(s['id'])) out.push(`id ${JSON.stringify(s['id'])}: lowercase letters, digits, - and _`)
  if (!isString(s['name']) || s['name'].trim() === '') out.push('it has no name')
  if (!isString(s['description'])) out.push('its description is text')
  if (s['kind'] !== 'action' && s['kind'] !== 'emitter') out.push(`kind ${JSON.stringify(s['kind'])}: action or emitter`)
  if (!strings(s['urls'])) out.push('its URL patterns are a list of text')
  else if (s['urls'].length === 0) out.push('it has no URL pattern')
  else {
    for (const url of s['urls']) {
      try {
        new RegExp(url)
      } catch (err) {
        out.push(`URL pattern ${JSON.stringify(url)}: ${(err as Error).message}`)
      }
    }
  }
  if (!Array.isArray(s['triggers'])) out.push('its triggers are a list')
  else {
    for (const t of s['triggers']) {
      const wrong = triggerProblem(t)
      if (wrong) out.push(wrong)
    }
    if (s['kind'] === 'emitter' && s['triggers'].length === 0) out.push('an emitter needs a trigger')
  }
  if (!strings(s['intents'])) out.push('its intents are a list of text')
  const emitTo = s['emitTo']
  if (typeof emitTo !== 'object' || emitTo === null || Array.isArray(emitTo)) out.push('emitTo is an object')
  else {
    for (const key of ['fdc3Channel', 'contextType', 'topic', 'stream']) {
      const v = (emitTo as Record<string, unknown>)[key]
      if (v !== undefined && !isString(v)) out.push(`emitTo.${key} is text`)
    }
  }
  if (!isString(s['code'])) out.push('its code is text')
  else if (s['code'].length > 512 * 1024) out.push('its code is over 512 KiB')
  if (typeof s['enabled'] !== 'boolean') out.push('enabled is true or false')
  return out
}

/** A whole script from what was given, with the defaults. */
export function normalize(input: ScriptInput, previous?: Script): Script {
  const base: Script = previous ?? {
    id: slug(input.name),
    name: input.name,
    description: '',
    kind: 'action',
    urls: [],
    triggers: [],
    intents: [],
    emitTo: {},
    code: '',
    enabled: true,
    version: 0,
    updatedAt: 0,
    updatedBy: 'local',
  }
  // Only a script's own fields are taken: what else came is dropped, and
  // its version and who changed it are the store's to say.
  const pick = <K extends keyof ScriptInput>(key: K): Script[K] =>
    (input[key] === undefined ? base[key] : input[key]) as Script[K]
  const list = <T>(v: T[] | unknown): T[] => (Array.isArray(v) ? [...(v as T[])] : (v as T[]))
  return {
    ...base,
    id: input.id ?? base.id,
    name: input.name,
    description: pick('description'),
    kind: pick('kind'),
    urls: list<string>(pick('urls')),
    triggers: list<Trigger>(pick('triggers')),
    intents: list<string>(pick('intents')),
    emitTo: typeof input.emitTo === 'object' && input.emitTo !== null ? { ...input.emitTo } : pick('emitTo'),
    code: pick('code'),
    enabled: pick('enabled'),
  }
}

/** Whether `url` is one of the script's. */
export function matches(script: Pick<Script, 'urls'>, url: string): boolean {
  return script.urls.some((pattern) => {
    try {
      return new RegExp(pattern).test(url)
    } catch {
      return false
    }
  })
}

export const EXAMPLE_ACTION = `// An action: runs when asked, and what it returns is its result.
// \`imux\` has: waitFor(selector), click(selector), fill(selector, value),
// text(selector), all(selector), sleep(ms), emit(data), log(...), params.
const button = await imux.waitFor('button[type=submit]')
imux.fill('input[name=q]', imux.params.query ?? 'imux')
button.click()
return { title: document.title, url: location.href }
`

export const EXAMPLE_EMITTER = `// An emitter: runs on its triggers, and sends what it finds with imux.emit.
const rows = imux.all('table tr').map((tr) => [...tr.cells].map((td) => td.textContent.trim()))
imux.emit({ type: 'imux.table', rows, url: location.href })
`
