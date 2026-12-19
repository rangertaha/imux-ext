// The script editor and tester.

import { EditorView, basicSetup } from 'codemirror'
import { javascript } from '@codemirror/lang-javascript'
import { parse } from 'acorn'
import { linter, lintGutter, type Diagnostic } from '@codemirror/lint'
import { EditorState } from '@codemirror/state'
import { $, ask, h, json, onTell, when } from './common.js'
import { EXAMPLE_ACTION, EXAMPLE_EMITTER, slug, type Script, type ScriptKind, type ScriptVersion } from '../scripts/model.js'
import { formatTriggers, parseTriggers } from '../scripts/triggers.js'
import type { RunResult } from '../scripts/host.js'
import type { LogLine } from '../shared/messages.js'

interface Tab {
  id: number
  url?: string
  title?: string
  active: boolean
}

let scripts: Script[] = []
let current: Script | null = null
let dirty = false
/** Edits made so far: one made while a save or reload is under way is not overwritten. */
let edits = 0
let runId: string | null = null

/** Syntax errors as the page's runtime would meet them: the code is an async function's body. */
function syntax(view: EditorView): Diagnostic[] {
  const code = view.state.doc.toString()
  try {
    parse(code, { ecmaVersion: 'latest', sourceType: 'script', allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true })
    return []
  } catch (err) {
    const pos = (err as { pos?: number }).pos ?? 0
    return [{ from: pos, to: Math.min(code.length, pos + 1), severity: 'error', message: (err as Error).message }]
  }
}

const editor = new EditorView({
  parent: $('#code'),
  state: EditorState.create({
    doc: '',
    extensions: [
      basicSetup,
      javascript(),
      lintGutter(),
      linter(syntax),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) markDirty()
      }),
    ],
  }),
})

function markDirty(): void {
  edits += 1
  dirty = true
  $('#save').classList.add('primary')
  $('#state').textContent = 'unsaved'
}

function setCode(code: string): void {
  editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: code } })
}

const field = <T extends HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(id: string): T => $<T>(`#${id}`)

for (const id of ['name', 'sid', 'kind', 'urls', 'triggers', 'intents', 'fdc3Channel', 'contextType', 'topic', 'stream', 'description', 'enabled']) {
  field(id).addEventListener('input', markDirty)
}

async function refresh(select?: string): Promise<void> {
  scripts = await ask<Script[]>({ ask: 'scripts.list' })
  const list = $('#list')
  list.replaceChildren(
    ...scripts.map((s) =>
      h(
        'li',
        { class: s.id === (select ?? current?.id) ? 'on' : '', onclick: () => void open(s.id) },
        h('span', { class: `kind ${s.kind}` }, s.kind === 'action' ? 'A' : 'E'),
        h('span', { class: s.enabled ? '' : 'off' }, s.name),
        h('small', {}, `v${s.version}`),
      ),
    ),
  )
  if (scripts.length === 0) list.append(h('li', { class: 'empty' }, 'No scripts yet.'))
}

async function open(id: string): Promise<void> {
  if (dirty && !confirmLeave()) return
  const script = await ask<Script | undefined>({ ask: 'scripts.get', id })
  if (script) show(script)
  await refresh(id)
}

function confirmLeave(): boolean {
  // An inline confirmation: the dirty marker says why.
  const leave = $('#state').dataset['leave'] === '1'
  if (leave) return true
  $('#state').dataset['leave'] = '1'
  $('#state').textContent = 'unsaved: click again to discard'
  setTimeout(() => delete $('#state').dataset['leave'], 3000)
  return false
}

function show(script: Script): void {
  current = script
  field<HTMLInputElement>('name').value = script.name
  field<HTMLInputElement>('sid').value = script.id
  field<HTMLInputElement>('sid').disabled = script.version > 0
  field<HTMLSelectElement>('kind').value = script.kind
  field<HTMLTextAreaElement>('urls').value = script.urls.join('\n')
  field<HTMLTextAreaElement>('triggers').value = formatTriggers(script.triggers)
  field<HTMLInputElement>('intents').value = script.intents.join(', ')
  field<HTMLInputElement>('fdc3Channel').value = script.emitTo.fdc3Channel ?? ''
  field<HTMLInputElement>('contextType').value = script.emitTo.contextType ?? ''
  field<HTMLInputElement>('topic').value = script.emitTo.topic ?? ''
  field<HTMLInputElement>('stream').value = script.emitTo.stream ?? ''
  field<HTMLInputElement>('description').value = script.description
  field<HTMLInputElement>('enabled').checked = script.enabled
  setCode(script.code)
  dirty = false
  $('#save').classList.remove('primary')
  $('#state').textContent = script.version > 0 ? `v${script.version}, ${when(script.updatedAt)} by ${script.updatedBy}` : 'new'
  $('#banner').hidden = true
  $('#problems').textContent = ''
  $('#history').replaceChildren()
  $('#form').hidden = false
  void tabs()
}

function blank(kind: ScriptKind): Script {
  return {
    id: '',
    name: kind === 'action' ? 'New action' : 'New emitter',
    description: '',
    kind,
    urls: ['^https://example\\.com/'],
    triggers: kind === 'emitter' ? [{ on: 'load' }] : [],
    intents: [],
    emitTo: kind === 'emitter' ? { stream: 'example' } : {},
    code: kind === 'action' ? EXAMPLE_ACTION : EXAMPLE_EMITTER,
    enabled: true,
    version: 0,
    updatedAt: 0,
    updatedBy: 'local',
  }
}

/** The form as a script, or what is wrong with it. */
function read(): { script?: Omit<Script, 'version' | 'updatedAt' | 'updatedBy'>; errors: string[] } {
  const name = field<HTMLInputElement>('name').value.trim()
  const id = field<HTMLInputElement>('sid').value.trim() || slug(name)
  const { triggers, errors } = parseTriggers(field<HTMLTextAreaElement>('triggers').value)
  const emitTo = Object.fromEntries(
    ['fdc3Channel', 'contextType', 'topic', 'stream']
      .map((k) => [k, field<HTMLInputElement>(k).value.trim()])
      .filter(([, v]) => v !== ''),
  )
  return {
    errors,
    script: {
      id,
      name,
      description: field<HTMLInputElement>('description').value.trim(),
      kind: field<HTMLSelectElement>('kind').value as ScriptKind,
      urls: field<HTMLTextAreaElement>('urls')
        .value.split('\n')
        .map((l) => l.trim())
        .filter(Boolean),
      triggers,
      intents: field<HTMLInputElement>('intents')
        .value.split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      emitTo,
      code: editor.state.doc.toString(),
      enabled: field<HTMLInputElement>('enabled').checked,
    },
  }
}

async function save(): Promise<void> {
  const { script, errors } = read()
  if (errors.length > 0 || !script) {
    $('#problems').textContent = errors.join('\n')
    return
  }
  const before = edits
  try {
    const saved = await ask<Script>({ ask: 'scripts.put', script, expected: current?.version ?? 0 })
    if (edits === before) show(saved)
    else {
      // Typed on while it saved: that stays, unsaved, on top of the new version.
      current = saved
      field<HTMLInputElement>('sid').disabled = true
      $('#state').textContent = `v${saved.version} saved; changed since`
    }
    await refresh(saved.id)
  } catch (err) {
    $('#problems').textContent = (err as Error).message
  }
}

async function remove(): Promise<void> {
  if (!current || current.version === 0) return
  const button = $('#delete')
  if (button.dataset['sure'] !== '1') {
    button.dataset['sure'] = '1'
    button.textContent = 'Delete: sure?'
    setTimeout(() => {
      delete button.dataset['sure']
      button.textContent = 'Delete'
    }, 3000)
    return
  }
  await ask({ ask: 'scripts.delete', id: current.id })
  current = null
  dirty = false
  $('#form').hidden = true
  await refresh()
}

async function history(): Promise<void> {
  if (!current) return
  const versions = await ask<ScriptVersion[]>({ ask: 'scripts.versions', id: current.id })
  $('#history').replaceChildren(
    ...versions.map((v) =>
      h(
        'li',
        {},
        `v${v.version} · ${when(v.at)} · ${v.by} `,
        h('button', { onclick: () => (setCode(v.code), markDirty()) }, 'Load'),
      ),
    ),
  )
}

async function tabs(): Promise<void> {
  const all = await ask<Tab[]>({ ask: 'tabs.list' })
  const patterns = field<HTMLTextAreaElement>('urls')
    .value.split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const matching = (url = ''): boolean =>
    patterns.some((p) => {
      try {
        return new RegExp(p).test(url)
      } catch {
        return false
      }
    })
  const select = $<HTMLSelectElement>('#tab')
  const before = select.value
  select.replaceChildren(
    ...all
      .filter((t) => t.url?.startsWith('http'))
      .sort((a, b) => Number(matching(b.url)) - Number(matching(a.url)))
      .map((t) => h('option', { value: String(t.id) }, `${matching(t.url) ? '● ' : '○ '}${t.title ?? ''} — ${t.url ?? ''}`)),
  )
  if (before) select.value = before
}

function logLine(line: LogLine): HTMLElement {
  return h('div', { class: `log ${line.level}` }, `${new Date(line.atMs).toLocaleTimeString()} ${line.text}`)
}

async function test(): Promise<void> {
  const tabId = Number($<HTMLSelectElement>('#tab').value)
  if (!tabId) {
    $('#result').textContent = 'Open a page to test in.'
    return
  }
  let params: unknown
  try {
    const text = $<HTMLTextAreaElement>('#params').value.trim()
    params = text === '' ? {} : JSON.parse(text)
  } catch (err) {
    $('#result').textContent = `params: ${(err as Error).message}`
    return
  }
  $('#result').textContent = 'running…'
  $('#logs').replaceChildren()
  $('#emits').replaceChildren()
  const { script } = read()
  try {
    runId = 'pending'
    const result = await ask<RunResult>({
      ask: 'scripts.test',
      code: editor.state.doc.toString(),
      kind: script?.kind ?? 'action',
      tabId,
      params,
    })
    $('#result').className = result.ok ? 'ok' : 'error'
    $('#result').textContent = result.ok ? json(result.value) : (result.error ?? 'failed')
    $('#logs').append(...result.logs.map(logLine))
  } catch (err) {
    $('#result').className = 'error'
    $('#result').textContent = (err as Error).message
  } finally {
    runId = null
  }
}

onTell((message) => {
  switch (message.tell) {
    case 'scripts.changed':
      void refresh().then(async () => {
        if (!current || current.version === 0) return
        const fresh = scripts.find((s) => s.id === current!.id)
        if (!fresh) {
          $('#banner').hidden = false
          $('#banner').textContent = `${current.name} was deleted elsewhere. Save to keep it.`
          current = { ...current, version: 0 }
        } else if (fresh.version !== current.version) {
          if (!dirty) {
            const before = edits
            const full = await ask<Script>({ ask: 'scripts.get', id: fresh.id })
            if (edits === before) return show(full)
          }
          // Changes here unsaved: theirs are offered, not put over them.
          $('#banner').hidden = false
          $('#banner').replaceChildren(
            `${fresh.name} was changed by ${fresh.updatedBy} (v${fresh.version}). `,
            h('button', { onclick: () => void ask<Script>({ ask: 'scripts.get', id: fresh.id }).then(show) }, 'Load theirs'),
          )
        }
      })
      break
    case 'emitted':
      if (runId !== null && message.id === 'test') $('#emits').append(h('pre', {}, json(message.data)))
      break
    case 'log':
      if (runId !== null && message.id === 'test') $('#logs').append(logLine(message.line))
      break
    case 'mesh.changed':
      break
  }
})

$('#new-action').addEventListener('click', () => (dirty && !confirmLeave()) || show(blank('action')))
$('#new-emitter').addEventListener('click', () => (dirty && !confirmLeave()) || show(blank('emitter')))
$('#save').addEventListener('click', () => void save())
$('#delete').addEventListener('click', () => void remove())
$('#show-history').addEventListener('click', () => void history())
$('#run').addEventListener('click', () => void test())
$('#reload-tabs').addEventListener('click', () => void tabs())
$('#export').addEventListener('click', () => {
  const blob = new Blob([json(scripts)], { type: 'application/json' })
  const a = h('a', { href: URL.createObjectURL(blob), download: 'imux-scripts.json' })
  a.click()
  URL.revokeObjectURL(a.href)
})
$<HTMLInputElement>('#import').addEventListener('change', async (event) => {
  const file = (event.target as HTMLInputElement).files?.[0]
  if (!file) return
  const problems: string[] = []
  try {
    const list = JSON.parse(await file.text()) as Script[]
    for (const s of Array.isArray(list) ? list : [list]) {
      const { version: _v, updatedAt: _a, updatedBy: _b, ...input } = s
      await ask({ ask: 'scripts.put', script: input }).catch((err: Error) => problems.push(`${s.id}: ${err.message}`))
    }
  } catch (err) {
    problems.push((err as Error).message)
  }
  $('#list-problems').textContent = problems.join('\n')
  await refresh()
})
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 's') {
    e.preventDefault()
    void save()
  }
})
window.addEventListener('beforeunload', (e) => {
  if (dirty) e.preventDefault()
})

const wanted = new URLSearchParams(location.search).get('id')
void refresh().then(() => (wanted ? open(wanted) : undefined))
