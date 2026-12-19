// The script editor and tester.

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { ask, json, useLoad, useTell, when } from './common.js'
import { Code, type CodeHandle } from './code.js'
import { Kind, Pane, mount } from './parts.js'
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

/** The form's fields, as typed. */
interface Fields {
  name: string
  id: string
  kind: ScriptKind
  urls: string
  triggers: string
  intents: string
  fdc3Channel: string
  contextType: string
  topic: string
  stream: string
  description: string
  enabled: boolean
}

function fieldsOf(s: Script): Fields {
  return {
    name: s.name,
    id: s.id,
    kind: s.kind,
    urls: s.urls.join('\n'),
    triggers: formatTriggers(s.triggers),
    intents: s.intents.join(', '),
    fdc3Channel: s.emitTo.fdc3Channel ?? '',
    contextType: s.emitTo.contextType ?? '',
    topic: s.emitTo.topic ?? '',
    stream: s.emitTo.stream ?? '',
    description: s.description,
    enabled: s.enabled,
  }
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

const split = (text: string, by: string): string[] =>
  text
    .split(by)
    .map((l) => l.trim())
    .filter(Boolean)

function matches(patterns: string[], url = ''): boolean {
  return patterns.some((p) => {
    try {
      return new RegExp(p).test(url)
    } catch {
      return false
    }
  })
}

/** A button that asks again before it does what it says. */
function Sure({ label, onSure }: { label: string; onSure: () => void }): ReactNode {
  const [asking, setAsking] = useState(false)
  useEffect(() => {
    if (!asking) return
    const t = setTimeout(() => setAsking(false), 3000)
    return () => clearTimeout(t)
  }, [asking])
  return (
    <button className={asking ? 'danger' : ''} onClick={() => (asking ? (setAsking(false), onSure()) : setAsking(true))}>
      {asking ? `${label}: sure?` : label}
    </button>
  )
}

function Editor(): ReactNode {
  const list = useLoad(() => ask<Script[]>({ ask: 'scripts.list' }))
  const [current, setCurrent] = useState<Script | null>(null)
  const [fields, setFields] = useState<Fields | null>(null)
  const [dirty, setDirty] = useState(false)
  const [state, setState] = useState('')
  const [banner, setBanner] = useState<ReactNode>(null)
  const [problems, setProblems] = useState('')
  const [history, setHistory] = useState<ScriptVersion[]>([])
  const [listProblems, setListProblems] = useState('')
  const [leaving, setLeaving] = useState(false)
  const code = useRef<CodeHandle>(null)
  /** Edits made so far: one made while a save or reload is under way is not overwritten. */
  const edits = useRef(0)
  // The newest of each, for what the background tells.
  const now = useRef({ current, dirty })
  useEffect(() => {
    now.current = { current, dirty }
  })

  const markDirty = useCallback(() => {
    edits.current += 1
    setDirty(true)
    setState('unsaved')
  }, [])

  const show = useCallback((script: Script) => {
    setCurrent(script)
    setFields(fieldsOf(script))
    code.current?.set(script.code)
    setDirty(false)
    setState(script.version > 0 ? `v${script.version}, ${when(script.updatedAt)} by ${script.updatedBy}` : 'new')
    setBanner(null)
    setProblems('')
    setHistory([])
  }, [])

  /** Whether what is unsaved may go: asked once, then yes for three seconds. */
  const mayLeave = (): boolean => {
    if (!dirty || leaving) return true
    setLeaving(true)
    setState('unsaved: click again to discard')
    setTimeout(() => setLeaving(false), 3000)
    return false
  }

  const open = async (id: string): Promise<void> => {
    if (!mayLeave()) return
    const script = await ask<Script | undefined>({ ask: 'scripts.get', id })
    if (script) show(script)
  }

  const edit = <K extends keyof Fields>(key: K, value: Fields[K]): void => {
    setFields((f) => (f ? { ...f, [key]: value } : f))
    markDirty()
  }

  /** The form as a script, or what is wrong with it. */
  const read = (): { script?: Omit<Script, 'version' | 'updatedAt' | 'updatedBy'>; errors: string[] } => {
    if (!fields) return { errors: ['nothing open'] }
    const { triggers, errors } = parseTriggers(fields.triggers)
    const emitTo = Object.fromEntries(
      (['fdc3Channel', 'contextType', 'topic', 'stream'] as const).map((k) => [k, fields[k].trim()]).filter(([, v]) => v !== ''),
    )
    return {
      errors,
      script: {
        id: fields.id.trim() || slug(fields.name.trim()),
        name: fields.name.trim(),
        description: fields.description.trim(),
        kind: fields.kind,
        urls: split(fields.urls, '\n'),
        triggers,
        intents: split(fields.intents, ','),
        emitTo,
        code: code.current?.get() ?? '',
        enabled: fields.enabled,
      },
    }
  }

  const save = async (): Promise<void> => {
    const { script, errors } = read()
    if (errors.length > 0 || !script) return setProblems(errors.join('\n'))
    const before = edits.current
    try {
      const saved = await ask<Script>({ ask: 'scripts.put', script, expected: current?.version ?? 0 })
      if (edits.current === before) show(saved)
      else {
        // Typed on while it saved: that stays, unsaved, on top of the new version.
        setCurrent(saved)
        setFields((f) => (f ? { ...f, id: saved.id } : f))
        setState(`v${saved.version} saved; changed since`)
      }
      list.reload()
    } catch (err) {
      setProblems((err as Error).message)
    }
  }

  const remove = async (): Promise<void> => {
    if (!current || current.version === 0) return
    await ask({ ask: 'scripts.delete', id: current.id })
    setCurrent(null)
    setFields(null)
    setDirty(false)
    list.reload()
  }

  // Saved elsewhere (imux, another window): shown if nothing here is unsaved, else offered.
  useTell((m) => {
    if (m.tell !== 'scripts.changed') return
    list.reload()
    void (async () => {
      const { current: open, dirty: unsaved } = now.current
      if (!open || open.version === 0) return
      const before = edits.current
      const fresh = await ask<Script | undefined>({ ask: 'scripts.get', id: open.id })
      if (!fresh) {
        setBanner(`${open.name} was deleted elsewhere. Save to keep it.`)
        setCurrent({ ...open, version: 0 })
        return
      }
      if (fresh.version === open.version) return
      // Nothing typed here, then or while it came: theirs is shown.
      if (!unsaved && edits.current === before) return show(fresh)
      setBanner(
        <>
          {fresh.name} was changed by {fresh.updatedBy} (v{fresh.version}).{' '}
          <button onClick={() => show(fresh)}>Load theirs</button>
        </>,
      )
    })()
  })

  useEffect(() => {
    const keys = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault()
        document.getElementById('save')?.click()
      }
    }
    const unload = (e: BeforeUnloadEvent): void => {
      if (now.current.dirty) e.preventDefault()
    }
    document.addEventListener('keydown', keys)
    window.addEventListener('beforeunload', unload)
    return () => {
      document.removeEventListener('keydown', keys)
      window.removeEventListener('beforeunload', unload)
    }
  }, [])

  useEffect(() => {
    const wanted = new URLSearchParams(location.search).get('id')
    if (wanted) void ask<Script | undefined>({ ask: 'scripts.get', id: wanted }).then((s) => s && show(s))
  }, [show])

  const exportAll = (): void => {
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([json(list.value ?? [])], { type: 'application/json' }))
    a.download = 'imux-scripts.json'
    a.click()
    URL.revokeObjectURL(a.href)
  }

  const importFile = async (file: File): Promise<void> => {
    const found: string[] = []
    try {
      const parsed = JSON.parse(await file.text()) as Script[] | Script
      for (const s of Array.isArray(parsed) ? parsed : [parsed]) {
        const { version: _v, updatedAt: _a, updatedBy: _b, ...input } = s
        await ask({ ask: 'scripts.put', script: input }).catch((err: Error) => found.push(`${s.id}: ${err.message}`))
      }
    } catch (err) {
      found.push((err as Error).message)
    }
    setListProblems(found.join('\n'))
    list.reload()
  }

  const newScript = (kind: ScriptKind): void => {
    if (mayLeave()) show(blank(kind))
  }

  return (
    <div className="editor">
      <Pane
        title="Scripts"
        className="side"
        actions={
          <>
            <button onClick={() => newScript('action')}>+ Action</button>
            <button onClick={() => newScript('emitter')}>+ Emitter</button>
          </>
        }
      >
        <ul className="list scripts">
          {list.value?.length === 0 ? <li className="muted">No scripts yet.</li> : null}
          {list.value?.map((s) => (
            <li key={s.id} className={s.id === current?.id ? 'on' : ''} onClick={() => void open(s.id)}>
              <Kind kind={s.kind} />
              <span className={`grow ${s.enabled ? '' : 'off'}`}>{s.name}</span>
              <small className="muted">v{s.version}</small>
            </li>
          ))}
        </ul>
        <div className="row">
          <button onClick={exportAll}>Export</button>
          <label className="file">
            Import
            <input type="file" accept="application/json" onChange={(e) => e.target.files?.[0] && void importFile(e.target.files[0])} />
          </label>
        </div>
        {listProblems ? <pre className="problems">{listProblems}</pre> : null}
      </Pane>

      <Pane
        title={fields ? fields.name || 'Unnamed' : 'No script open'}
        focused
        className="main"
        actions={
          fields ? (
            <>
              <label className="check">
                <input type="checkbox" checked={fields.enabled} onChange={(e) => edit('enabled', e.target.checked)} /> on
              </label>
              <button id="save" className={dirty ? 'primary' : ''} onClick={() => void save()}>
                Save
              </button>
              <button onClick={() => current && void ask<ScriptVersion[]>({ ask: 'scripts.versions', id: current.id }).then(setHistory)}>
                History
              </button>
              <Sure label="Delete" onSure={() => void remove()} />
            </>
          ) : null
        }
      >
        {banner ? <div className="banner">{banner}</div> : null}
        <div hidden={!fields} className="form">
          {fields ? (
            <>
              <small className="muted">{state}</small>
              <div className="grid2">
                <div>
                  <label htmlFor="fname">Name</label>
                  <input id="fname" value={fields.name} onChange={(e) => edit('name', e.target.value)} />
                  <label htmlFor="sid">Id</label>
                  <input
                    id="sid"
                    value={fields.id}
                    placeholder="made from the name"
                    disabled={(current?.version ?? 0) > 0}
                    onChange={(e) => edit('id', e.target.value)}
                  />
                  <label htmlFor="kind">Kind</label>
                  <select id="kind" value={fields.kind} onChange={(e) => edit('kind', e.target.value as ScriptKind)}>
                    <option value="action">action: runs when asked, returns a result</option>
                    <option value="emitter">emitter: runs on triggers, emits data</option>
                  </select>
                  <label htmlFor="urls">URL patterns (regular expressions, one a line)</label>
                  <textarea id="urls" rows={3} value={fields.urls} onChange={(e) => edit('urls', e.target.value)} />
                  <label htmlFor="description">Description</label>
                  <input id="description" value={fields.description} onChange={(e) => edit('description', e.target.value)} />
                </div>
                <div>
                  <label htmlFor="triggers">Triggers (emitters): load · url · interval MS · mutation SELECTOR · event NAME</label>
                  <textarea
                    id="triggers"
                    rows={3}
                    value={fields.triggers}
                    placeholder={'load\nevent tabs.activated\nevent imux:build.done\nevent fdc3:fdc3.instrument'}
                    onChange={(e) => edit('triggers', e.target.value)}
                  />
                  <label htmlFor="intents">FDC3 intents handled (actions), comma-separated</label>
                  <input id="intents" value={fields.intents} placeholder="ViewChart, ViewQuote" onChange={(e) => edit('intents', e.target.value)} />
                  <div className="grid2">
                    <div>
                      <label htmlFor="fdc3Channel">Emit to FDC3 channel</label>
                      <input id="fdc3Channel" value={fields.fdc3Channel} placeholder="red" onChange={(e) => edit('fdc3Channel', e.target.value)} />
                    </div>
                    <div>
                      <label htmlFor="contextType">as context type</label>
                      <input
                        id="contextType"
                        value={fields.contextType}
                        placeholder="fdc3.instrument"
                        onChange={(e) => edit('contextType', e.target.value)}
                      />
                    </div>
                    <div>
                      <label htmlFor="topic">Publish to session topic</label>
                      <input id="topic" value={fields.topic} placeholder="prices.btc" onChange={(e) => edit('topic', e.target.value)} />
                    </div>
                    <div>
                      <label htmlFor="stream">Emit to stream</label>
                      <input id="stream" value={fields.stream} placeholder="prices" onChange={(e) => edit('stream', e.target.value)} />
                    </div>
                  </div>
                </div>
              </div>
              {problems ? <pre className="problems">{problems}</pre> : null}
            </>
          ) : null}
          <Code handle={code} onChange={markDirty} />
          {history.length > 0 ? (
            <ul className="list history">
              {history.map((v) => (
                <li key={v.version}>
                  <span className="grow">
                    v{v.version} · {when(v.at)} · {v.by}
                  </span>
                  <button
                    onClick={() => {
                      code.current?.set(v.code)
                      markDirty()
                    }}
                  >
                    Load
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
        {!fields ? <p className="muted">Open a script, or make one with + Action or + Emitter.</p> : null}
      </Pane>

      <Tester read={read} patterns={fields ? split(fields.urls, '\n') : []} />
    </div>
  )
}

function Tester({
  read,
  patterns,
}: {
  read: () => { script?: { kind: ScriptKind; code: string } }
  patterns: string[]
}): ReactNode {
  const tabs = useLoad(() => ask<Tab[]>({ ask: 'tabs.list' }))
  const [tab, setTab] = useState('')
  const [params, setParams] = useState('{}')
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)
  const [logs, setLogs] = useState<LogLine[]>([])
  const [emits, setEmits] = useState<unknown[]>([])
  const running = useRef(false)

  useTell((m) => {
    if (!running.current) return
    if (m.tell === 'emitted' && m.id === 'test') setEmits((e) => [...e, m.data])
    if (m.tell === 'log' && m.id === 'test') setLogs((l) => [...l, m.line])
  })

  const shown = (tabs.value ?? [])
    .filter((t) => t.url?.startsWith('http'))
    .sort((a, b) => Number(matches(patterns, b.url)) - Number(matches(patterns, a.url)))
  const chosen = tab || String(shown[0]?.id ?? '')

  const run = async (): Promise<void> => {
    const tabId = Number(chosen)
    if (!tabId) return setResult({ ok: false, text: 'Open a page to test in.' })
    let given: unknown
    try {
      given = params.trim() === '' ? {} : JSON.parse(params)
    } catch (err) {
      return setResult({ ok: false, text: `params: ${(err as Error).message}` })
    }
    const { script } = read()
    if (!script) return setResult({ ok: false, text: 'Open a script to test.' })
    setResult({ ok: true, text: 'running…' })
    setLogs([])
    setEmits([])
    running.current = true
    try {
      const r = await ask<RunResult>({ ask: 'scripts.test', code: script.code, kind: script.kind, tabId, params: given })
      setResult({ ok: r.ok, text: r.ok ? json(r.value) : (r.error ?? 'failed') })
      setLogs(r.logs)
    } catch (err) {
      setResult({ ok: false, text: (err as Error).message })
    } finally {
      running.current = false
    }
  }

  return (
    <Pane title="Test" className="tester">
      <label htmlFor="tab">In tab (● matches the patterns)</label>
      <div className="row">
        <select id="tab" className="grow" value={chosen} onChange={(e) => setTab(e.target.value)}>
          {shown.map((t) => (
            <option key={t.id} value={String(t.id)}>
              {matches(patterns, t.url) ? '● ' : '○ '}
              {t.title ?? ''} — {t.url ?? ''}
            </option>
          ))}
        </select>
        <button title="Reload the tab list" onClick={tabs.reload}>
          ↻
        </button>
      </div>
      <label htmlFor="params">Params (JSON, as imux.params)</label>
      <textarea id="params" rows={3} value={params} onChange={(e) => setParams(e.target.value)} />
      <div className="row">
        <button className="primary" onClick={() => void run()}>
          Run unsaved code
        </button>
      </div>
      <h3>Result</h3>
      {result ? <pre className={result.ok ? 'result ok' : 'result error'}>{result.text}</pre> : null}
      <h3>Emitted</h3>
      {emits.map((e, i) => (
        <pre key={i}>{json(e)}</pre>
      ))}
      <h3>Log</h3>
      {logs.map((l, i) => (
        <div key={i} className={`log ${l.level}`}>
          {new Date(l.atMs).toLocaleTimeString()} {l.text}
        </div>
      ))}
    </Pane>
  )
}

mount(<Editor />)
