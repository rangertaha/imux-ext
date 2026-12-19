// The relay, a content script in every page: it asks the background whether
// this page is one given FDC3; if it is, the background puts `window.fdc3`
// in the page, and this passes messages between it and the background.

import browser from 'webextension-polyfill'
import { FDC3_PORT, TAG, type OpRequest } from './protocol.js'

let port: browser.Runtime.Port | undefined
/** What the page asked before the first port: sent once it is there. */
let held: OpRequest[] | null = []
let retries = 0

const toPage = (message: unknown): void => window.postMessage(message, location.origin === 'null' ? '*' : location.origin)

// Listening before asking: the page's agent may speak as soon as it is put in.
window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window) return
  const data = event.data as OpRequest | undefined
  if (data?.[TAG] !== 'req') return
  if (port) {
    try {
      port.postMessage(data)
    } catch {
      // Gone: the reconnect's reset tells the page its calls were lost.
    }
  } else held?.push(data)
})

// The background may sleep (or a page come back from the back-forward cache)
// and the port drop: the relay connects again, which wakes it, and the page
// is told to give its listeners and channel anew. If the extension is gone,
// connecting throws and the relay stops.
function connect(again: boolean): void {
  let next: browser.Runtime.Port
  try {
    next = browser.runtime.connect({ name: FDC3_PORT })
  } catch {
    port = undefined
    return
  }
  port = next
  next.onMessage.addListener((message: unknown) => {
    retries = 0
    toPage(message)
  })
  next.onDisconnect.addListener(() => {
    if (port !== next) return
    port = undefined
    retries = Math.min(retries + 1, 6)
    setTimeout(() => connect(true), 250 * 2 ** retries)
  })
  if (again) toPage({ [TAG]: 'reset' })
  for (const request of held ?? []) next.postMessage(request)
  held = null
}

async function main(): Promise<void> {
  const wanted = (await browser.runtime.sendMessage({ fdc3: 'hello' }).catch(() => false)) as boolean
  if (!wanted) {
    held = null
    return
  }
  connect(false)
}

void main()
