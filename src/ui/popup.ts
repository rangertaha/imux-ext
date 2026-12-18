// The toolbar popup: the mesh at a glance, and the actions for this tab.

import browser from 'webextension-polyfill'
import { $, ask, h, json } from './common.js'
import type { NodeStatus } from '../mesh/node.js'
import type { RunResult } from '../scripts/host.js'

async function main(): Promise<void> {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true })
  const status = await ask<NodeStatus>({ ask: 'mesh.status' })
  const scriptsOk = await ask<{ available: boolean; why: string | null }>({ ask: 'userscripts.status' })

  $('#nodes').replaceChildren(
    ...(status.nodes.length === 0
      ? [h('li', { class: 'empty' }, 'No nodes yet: add one in Options.')]
      : status.nodes.map((n) =>
          h('li', { title: n.error ?? n.addr }, h('span', { class: n.connected ? 'dot on' : 'dot' }), n.name, n.error ? h('small', {}, ` ${n.error}`) : null),
        )),
  )
  if (!scriptsOk.available) $('#warning').textContent = scriptsOk.why ?? ''

  const url = tab?.url ?? ''
  const matching = url.startsWith('http') ? await ask<{ id: string; name: string; kind: string }[]>({ ask: 'scripts.matching', url }) : []
  $('#scripts').replaceChildren(
    ...(matching.length === 0
      ? [h('li', { class: 'empty' }, 'No scripts match this page.')]
      : matching.map((s) =>
          h(
            'li',
            {},
            h('span', { class: `kind ${s.kind}` }, s.kind === 'action' ? 'A' : 'E'),
            h('span', {}, s.name),
            s.kind === 'action' ? h('button', { onclick: () => void run(s.id, tab?.id) }, 'Run') : null,
            h('button', { onclick: () => void openEditor(s.id) }, 'Edit'),
          ),
        )),
  )
}

async function run(id: string, tabId?: number): Promise<void> {
  const out = $('#result')
  out.textContent = 'running…'
  try {
    const result = await ask<RunResult>({ ask: 'scripts.run', id, ...(tabId !== undefined ? { tabId } : {}) })
    out.className = result.ok ? 'ok' : 'error'
    out.textContent = result.ok ? json(result.value) : (result.error ?? 'failed')
  } catch (err) {
    out.className = 'error'
    out.textContent = (err as Error).message
  }
}

async function openEditor(id?: string): Promise<void> {
  await browser.tabs.create({ url: browser.runtime.getURL(`editor.html${id ? `?id=${encodeURIComponent(id)}` : ''}`) })
  window.close()
}

$('#editor').addEventListener('click', () => void openEditor())
$('#options').addEventListener('click', () => void browser.runtime.openOptionsPage().then(() => window.close()))
void main().catch((err: Error) => ($('#warning').textContent = err.message))
