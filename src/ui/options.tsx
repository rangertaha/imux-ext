// Options: the session the browser joins and its name there, what callers
// may do here, the topics scripts hear, FDC3 pages, and the theme.

import { useEffect, useState, type ReactNode } from 'react'
import { ask, useLoad, when } from './common.js'
import { InstallHelp, Pane, SessionChip, mount } from './parts.js'
import { load, save, type Settings } from '../shared/settings.js'
import { askForAccess, hasSiteAccess } from '../shared/platform.js'
import { isSubscription } from '../shared/topics.js'
import { THEME_NAMES } from '../shared/themes.js'
import type { Audit, Status } from '../imux/session.js'

const lines = (text: string): string[] =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)

/** What is wrong with the settings as given, in words. */
function problems(s: Settings): string[] {
  const out: string[] = []
  // It names the browser's service, browser.NAME, and its topics.
  if (!/^[A-Za-z0-9_-]+$/.test(s.name)) out.push(`name ${s.name || '(none)'}: letters, digits, - and _`)
  if (s.session !== '' && !/^[A-Za-z0-9_.-]+$/.test(s.session)) out.push(`session ${s.session}: a session's name, as imux -t takes it`)
  for (const t of s.topics) if (!isSubscription(t)) out.push(`topic ${t}: words of letters, digits, - and _ joined by dots, or ending .*`)
  for (const p of s.fdc3Sites) {
    // A page given window.fdc3 can raise intents and read channels: a
    // pattern says whose page from its start, not anywhere in the URL.
    if (!/^\^https?/.test(p)) out.push(`FDC3 site ${p}: start it with its origin, as ^https://app\\.example\\.com/`)
    try {
      new RegExp(p)
    } catch (err) {
      out.push(`FDC3 site ${p}: ${(err as Error).message}`)
    }
  }
  return out
}

function Options(): ReactNode {
  const status = useLoad(() => ask<Status>({ ask: 'imux.status' }), ['imux.changed'])
  const audit = useLoad(() => ask<Audit[]>({ ask: 'imux.audit' }), ['imux.changed'])
  const access = useLoad(async () => {
    const scripts = await ask<{ available: boolean; why: string | null }>({ ask: 'userscripts.status' })
    const sites = await hasSiteAccess()
    return { ok: scripts.available && sites, why: [scripts.why, sites ? null : 'No access to sites yet.'].filter(Boolean).join(' ') }
  })
  const [draft, setDraft] = useState<Settings>()
  const [topics, setTopics] = useState('')
  const [sites, setSites] = useState('')
  const [wrong, setWrong] = useState<string[]>([])
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    void load().then((s) => {
      setDraft(s)
      setTopics(s.topics.join('\n'))
      setSites(s.fdc3Sites.join('\n'))
    })
  }, [])
  if (!draft) return null

  const set = <K extends keyof Settings>(key: K, value: Settings[K]): void => setDraft({ ...draft, [key]: value })
  const store = async (): Promise<void> => {
    const next: Settings = { ...draft, name: draft.name.trim(), session: draft.session.trim(), topics: lines(topics), fdc3Sites: lines(sites) }
    const found = problems(next)
    setWrong(found)
    if (found.length > 0) return
    await save(next)
    setDraft(next)
    setSaved(true)
    setTimeout(() => setSaved(false), 2000)
  }

  return (
    <div className="options">
      <div className="bar">
        <strong className="brand">imux</strong>
        <SessionChip status={status.value} />
        <span className="grow" />
        <button onClick={() => void ask({ ask: 'imux.reconnect' }).then(status.reload)}>Reconnect</button>
      </div>

      {status.value?.state === 'missing' ? (
        <Pane title="Install imux" focused>
          <InstallHelp />
        </Pane>
      ) : null}

      <Pane title="Session" focused={status.value?.state === 'on'}>
        <label htmlFor="name">This browser's name: its methods are browser.NAME.*</label>
        <input id="name" value={draft.name} onChange={(e) => set('name', e.target.value)} />
        <label htmlFor="session">Session to join (empty: imux's default, 0)</label>
        <input id="session" value={draft.session} placeholder="0" onChange={(e) => set('session', e.target.value)} />
        {status.value?.state === 'on' ? (
          <p className="muted">
            Joined {status.value.session} as {status.value.service}, with the role {status.value.role}.
          </p>
        ) : status.value?.error ? (
          <p className="problems">{status.value.error}</p>
        ) : null}
      </Pane>

      <Pane title="Scripts">
        <div className="row">
          <span className="grow">{access.value?.ok ? 'Scripts can run.' : access.value?.why}</span>
          {access.value && !access.value.ok ? (
            <button className="primary" onClick={() => void askForAccess().then(access.reload)}>
              Allow
            </button>
          ) : null}
        </div>
        <label className="check">
          <input type="checkbox" checked={draft.remoteEdit} onChange={(e) => set('remoteEdit', e.target.checked)} /> imux may change and delete
          scripts (operators)
        </label>
        <label className="check">
          <input type="checkbox" checked={draft.remoteRun} onChange={(e) => set('remoteRun', e.target.checked)} /> imux may run actions and open,
          focus and close tabs (operators)
        </label>
        <label className="check">
          <input type="checkbox" checked={draft.pageRead} onChange={(e) => set('pageRead', e.target.checked)} /> imux may read pages' text and
          take screenshots (operators)
        </label>
      </Pane>

      <Pane title="Topics">
        <label htmlFor="topics">
          Heard for scripts' <code>event imux:TOPIC</code> triggers, one a line (<code>build.*</code> for a prefix)
        </label>
        <textarea id="topics" rows={3} value={topics} placeholder="build.done" onChange={(e) => setTopics(e.target.value)} />
        <p className="muted">
          Scripts publish in the session. For a topic to reach other machines, list it under <code>share</code> in mesh.toml.
        </p>
      </Pane>

      <Pane title="FDC3">
        <label htmlFor="sites">Pages given window.fdc3, which share the session's channels and intents: URL regular expressions, one a line</label>
        <textarea id="sites" rows={3} value={sites} placeholder="^https://app\.example\.com/" onChange={(e) => setSites(e.target.value)} />
      </Pane>

      <Pane title="Terminals">
        <label className="check">
          <input type="checkbox" checked={draft.terminals} onChange={(e) => set('terminals', e.target.checked)} /> Show the session's panes in
          a browser page, and type into them
        </label>
        <p className="muted">Only the extension's own terminal page can; web pages and callers through imux can't.</p>
      </Pane>

      <Pane title="Theme">
        <label htmlFor="theme">Colours</label>
        <select id="theme" value={draft.theme} onChange={(e) => set('theme', e.target.value)}>
          <option value="">The session's</option>
          {THEME_NAMES.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </Pane>

      <div className="row save">
        <button className="primary" onClick={() => void store()}>
          Save
        </button>
        {saved ? <span className="ok">Saved.</span> : null}
      </div>
      {wrong.length > 0 ? <pre className="problems">{wrong.join('\n')}</pre> : null}

      <Pane title="Calls from imux">
        <ul className="list audit">
          {audit.value?.length === 0 ? <li className="muted">None yet.</li> : null}
          {audit.value?.slice(0, 100).map((a, i) => (
            <li key={`${a.atMs}-${i}`} className={a.status === 'ok' ? '' : 'refused'}>
              <span className="muted">{when(a.atMs)}</span> {a.peer} <code>{a.method}</code> {a.status}
            </li>
          ))}
        </ul>
      </Pane>
    </div>
  )
}

mount(<Options />)
