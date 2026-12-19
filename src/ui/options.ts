// Options: the browser's name and peer id, the nodes it joins, and what
// nodes may do here.

import { $, ask, h, onTell, when } from './common.js'
import { load, save, type NodeEntry, type Settings } from '../shared/settings.js'
import { askForAccess, hasSiteAccess } from '../shared/platform.js'
import type { Audit, NodeStatus } from '../mesh/node.js'
import { isRole, isTopic } from '../mesh/guard.js'

let settings: Settings

function nodeRow(node: NodeEntry): HTMLElement {
  const role = h(
    'select',
    { class: 'role' },
    ...['viewer', 'operator', 'admin'].map((r) => h('option', { value: r, ...(r === node.role ? { selected: true } : {}) }, r)),
  )
  return h(
    'div',
    { class: 'node' },
    h('input', { class: 'name', placeholder: 'laptop', value: node.name }),
    h('input', { class: 'addr', placeholder: '/ip4/127.0.0.1/tcp/4002/ws/p2p/12D3KooW…', value: node.addr }),
    role,
    h('button', { onclick: (e: Event) => (e.target as HTMLElement).closest('.node')?.remove() }, 'Remove'),
  )
}

async function render(): Promise<void> {
  settings = await load()
  $<HTMLInputElement>('#name').value = settings.name
  $('#nodes').replaceChildren(...settings.nodes.map(nodeRow))
  $<HTMLTextAreaElement>('#topics').value = settings.topics.join('\n')
  $<HTMLTextAreaElement>('#fdc3Sites').value = settings.fdc3Sites.join('\n')
  $<HTMLInputElement>('#remoteEdit').checked = settings.remoteEdit
  $<HTMLInputElement>('#remoteRun').checked = settings.remoteRun
  $<HTMLInputElement>('#pageRead').checked = settings.pageRead
  await status()
}

async function status(): Promise<void> {
  const s = await ask<NodeStatus>({ ask: 'mesh.status' })
  $('#peer').textContent = s.peerId || '(starting)'
  $('#add-command').textContent =
    `imux mesh peer add ${settings.name} --id ${s.peerId} --role operator\n` +
    `# and in ~/.config/imux/mesh.toml, under [peer.${settings.name}]:\n` +
    `#   publish = ["browser.*", "fdc3.channel.*"]`
  $('#status').replaceChildren(
    ...s.nodes.map((n) => h('li', {}, h('span', { class: n.connected ? 'dot on' : 'dot' }), `${n.name} `, h('small', {}, n.connected ? 'connected' : (n.error ?? 'not connected')))),
  )
  const scripts = await ask<{ available: boolean; why: string | null }>({ ask: 'userscripts.status' })
  const sites = await hasSiteAccess()
  $('#access').textContent = scripts.available && sites ? 'Scripts can run.' : [scripts.why, sites ? null : 'No access to sites yet.'].filter(Boolean).join(' ')
  $('#grant').hidden = scripts.available && sites
  const audit = await ask<Audit[]>({ ask: 'mesh.audit' })
  $('#audit').replaceChildren(...audit.slice(0, 100).map((a) => h('li', { class: a.status === 'ok' ? '' : 'refused' }, `${when(a.atMs)} ${a.peer} ${a.method}: ${a.status}`)))
}

function lines(id: string): string[] {
  return $<HTMLTextAreaElement>(id)
    .value.split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
}

async function store(): Promise<void> {
  const problems: string[] = []
  const nodes: NodeEntry[] = [...document.querySelectorAll<HTMLElement>('#nodes .node')]
    .map((row) => ({
      name: $<HTMLInputElement>('.name', row).value.trim(),
      addr: $<HTMLInputElement>('.addr', row).value.trim(),
      role: $<HTMLSelectElement>('.role', row).value as NodeEntry['role'],
    }))
    .filter((n) => n.name !== '' || n.addr !== '')
  const name = $<HTMLInputElement>('#name').value.trim() || 'browser'
  // It goes into `imux mesh peer add NAME` and `[peer.NAME]`.
  if (!/^[A-Za-z0-9_-]+$/.test(name)) problems.push(`name ${name}: letters, digits, - and _`)
  const named = new Set<string>()
  for (const n of nodes) {
    if (named.has(n.name)) problems.push(`${n.name}: two nodes with one name`)
    named.add(n.name)
    if (!/^[A-Za-z0-9_-]+$/.test(n.name)) problems.push(`${n.name || '(no name)'}: a name of letters, digits, - and _`)
    if (!/\/p2p\/[1-9A-HJ-NP-Za-km-z]+$/.test(n.addr)) problems.push(`${n.name}: the address ends in /p2p/PEER_ID`)
    if (!/\/(ws|wss|tls\/ws)\//.test(n.addr)) problems.push(`${n.name}: a browser reaches a node over /ws (local) or /tls/ws`)
    if (!isRole(n.role)) problems.push(`${n.name}: role`)
  }
  const topics = lines('#topics')
  for (const t of topics) if (!isTopic(t)) problems.push(`topic ${t}: words of letters, digits, - and _ joined by dots (no patterns)`)
  const fdc3Sites = lines('#fdc3Sites')
  for (const p of fdc3Sites) {
    // A page given window.fdc3 can raise intents into scripts and read
    // channels: a pattern says whose page from its start, not anywhere in the URL.
    if (!/^\^https?/.test(p)) problems.push(`FDC3 site ${p}: start it with its origin, as ^https://app\\.example\\.com/`)
    try {
      new RegExp(p)
    } catch (err) {
      problems.push(`FDC3 site ${p}: ${(err as Error).message}`)
    }
  }
  $('#problems').textContent = problems.join('\n')
  if (problems.length > 0) return
  await save({
    name,
    nodes,
    topics,
    fdc3Sites,
    remoteEdit: $<HTMLInputElement>('#remoteEdit').checked,
    remoteRun: $<HTMLInputElement>('#remoteRun').checked,
    pageRead: $<HTMLInputElement>('#pageRead').checked,
  })
  $('#saved').textContent = 'Saved.'
  setTimeout(() => ($('#saved').textContent = ''), 2000)
  await render()
}

$('#add-node').addEventListener('click', () => $('#nodes').append(nodeRow({ name: '', addr: '', role: 'operator' })))
$('#save').addEventListener('click', () => void store())
$('#grant').addEventListener('click', () => void askForAccess().then(status))
$('#reconnect').addEventListener('click', () => void ask({ ask: 'mesh.reconnect' }).then(status))
$('#copy').addEventListener('click', () => void navigator.clipboard.writeText($('#add-command').textContent ?? ''))
onTell((m) => {
  if (m.tell === 'mesh.changed') void status()
})
void render()
