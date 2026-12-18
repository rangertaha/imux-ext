// Scripts: JavaScript run in pages whose URL matches, kept in the browser's
// database, edited here or from imux.

export type ScriptKind = 'action' | 'emitter'

/** When an emitter runs (an action runs when asked). */
export type Trigger =
  | { on: 'load' }
  | { on: 'url' }
  | { on: 'mutation'; selector: string }
  | { on: 'interval'; ms: number }
  /** A browser event (`tabs.activated`), a mesh topic (`mesh:build.done`) or an FDC3 context type (`fdc3:fdc3.instrument`). */
  | { on: 'event'; name: string }

/** Where an emitter's data goes. */
export interface Destination {
  /** An FDC3 channel (a user channel's id, or an app channel's). */
  fdc3Channel?: string
  /** The FDC3 context type the data is sent as, when it has no `type`. */
  contextType?: string
  /** A mesh topic, published as `topic` (under the browser's `publish` list on each node). */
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
  /** Who changed it last: `local`, or the mesh node's name. */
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

/** An id made from a name: `Fill login form` → `fill-login-form`. */
export function slug(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return s === '' ? 'script' : s
}

/** What is wrong with a script, if anything. */
export function problems(script: Script): string[] {
  const out: string[] = []
  if (!ID.test(script.id)) out.push(`id ${JSON.stringify(script.id)}: lowercase letters, digits, - and _`)
  if (script.name.trim() === '') out.push('it has no name')
  if (script.kind !== 'action' && script.kind !== 'emitter') out.push(`kind ${String(script.kind)}`)
  if (script.urls.length === 0) out.push('it has no URL pattern')
  for (const url of script.urls) {
    try {
      new RegExp(url)
    } catch (err) {
      out.push(`URL pattern ${JSON.stringify(url)}: ${(err as Error).message}`)
    }
  }
  for (const t of script.triggers) {
    if (t.on === 'interval' && !(t.ms >= 250)) out.push('an interval is at least 250 ms')
    if (t.on === 'mutation' && t.selector.trim() === '') out.push('a mutation trigger needs a selector')
    if (t.on === 'event' && t.name.trim() === '') out.push('an event trigger needs a name')
  }
  if (script.kind === 'emitter' && script.triggers.length === 0) out.push('an emitter needs a trigger')
  if (script.code.length > 512 * 1024) out.push('its code is over 512 KiB')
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
  return {
    ...base,
    ...input,
    id: input.id ?? base.id,
    urls: [...(input.urls ?? base.urls)],
    triggers: [...(input.triggers ?? base.triggers)],
    intents: [...(input.intents ?? base.intents)],
    emitTo: { ...(input.emitTo ?? base.emitTo) },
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
