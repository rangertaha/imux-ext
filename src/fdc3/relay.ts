// The relay, a content script in every page: it asks the background whether
// this page is one given FDC3; if it is, the background puts `window.fdc3`
// in the page, and this passes messages between it and the background.

import browser from 'webextension-polyfill'
import { FDC3_PORT, TAG, type OpRequest } from './protocol.js'

let port: browser.Runtime.Port | undefined
let held: OpRequest[] | null = []

// Listening before asking: the page's agent may speak as soon as it is put in.
window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window) return
  const data = event.data as OpRequest | undefined
  if (data?.[TAG] !== 'req') return
  if (port) port.postMessage(data)
  else held?.push(data)
})

async function main(): Promise<void> {
  const wanted = (await browser.runtime.sendMessage({ fdc3: 'hello' }).catch(() => false)) as boolean
  if (!wanted) {
    held = null
    return
  }
  port = browser.runtime.connect({ name: FDC3_PORT })
  port.onMessage.addListener((message: unknown) => {
    window.postMessage(message, location.origin === 'null' ? '*' : location.origin)
  })
  for (const request of held ?? []) port.postMessage(request)
  held = null
}

void main()
