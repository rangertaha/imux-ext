// The toolbar popup: the session at a glance, and the scripts for this tab.

import { useState, type ReactNode } from 'react'
import browser from 'webextension-polyfill'
import { ask, json, useLoad } from './common.js'
import { load } from '../shared/settings.js'
import { InstallHelp, Kind, Pane, SessionChip, mount } from './parts.js'
import type { Status } from '../imux/session.js'
import type { RunResult } from '../scripts/host.js'

interface Matching {
  id: string
  name: string
  kind: string
}

async function openEditor(id?: string): Promise<void> {
  await browser.tabs.create({ url: browser.runtime.getURL(`editor.html${id ? `?id=${encodeURIComponent(id)}` : ''}`) })
  window.close()
}

function Popup(): ReactNode {
  const status = useLoad(() => ask<Status>({ ask: 'imux.status' }), ['imux.changed'])
  const scripts = useLoad(() => ask<{ available: boolean; why: string | null }>({ ask: 'userscripts.status' }))
  const page = useLoad(async () => {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true })
    const url = tab?.url ?? ''
    const matching = url.startsWith('http') ? await ask<Matching[]>({ ask: 'scripts.matching', url }) : []
    return { tab: tab?.id, matching }
  }, ['scripts.changed'])
  const settings = useLoad(load)
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)

  const run = async (id: string): Promise<void> => {
    setResult({ ok: true, text: 'running…' })
    try {
      const r = await ask<RunResult>({ ask: 'scripts.run', id, ...(page.value?.tab !== undefined ? { tabId: page.value.tab } : {}) })
      setResult({ ok: r.ok, text: r.ok ? json(r.value) : (r.error ?? 'failed') })
    } catch (err) {
      setResult({ ok: false, text: (err as Error).message })
    }
  }

  return (
    <div className="popup">
      <div className="bar">
        <strong className="brand">imux</strong>
        <SessionChip status={status.value} />
        <span className="grow" />
        {settings.value?.terminals ? (
          <button onClick={() => void browser.tabs.create({ url: browser.runtime.getURL('terminal.html') }).then(() => window.close())}>
            Terminal
          </button>
        ) : null}
        <button onClick={() => void openEditor()}>Scripts</button>
        <button onClick={() => void browser.runtime.openOptionsPage().then(() => window.close())}>Options</button>
      </div>
      {status.value?.state === 'missing' ? <InstallHelp /> : null}
      {status.value?.state === 'off' && status.value.error ? <p className="problems">{status.value.error}</p> : null}
      {scripts.value && !scripts.value.available ? <p className="problems">{scripts.value.why}</p> : null}
      <Pane title="This page" focused>
        <ul className="list">
          {page.value?.matching.length === 0 ? <li className="muted">No scripts match this page.</li> : null}
          {page.value?.matching.map((s) => (
            <li key={s.id}>
              <Kind kind={s.kind} />
              <span className="grow">{s.name}</span>
              {s.kind === 'action' ? <button onClick={() => void run(s.id)}>Run</button> : null}
              <button onClick={() => void openEditor(s.id)}>Edit</button>
            </li>
          ))}
        </ul>
        {result ? <pre className={result.ok ? 'result ok' : 'result error'}>{result.text}</pre> : null}
      </Pane>
    </div>
  )
}

mount(<Popup />)
