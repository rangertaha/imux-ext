// A port to imux's native host of the terminal page's own: one pane stream,
// or the session whole, each on a port of its own (docs/browser.md).

import browser from 'webextension-polyfill'
import { HOST } from '../imux/session.js'

export interface NativePort {
  /** What imux answered the first message: `{ok}` or `{error}`. */
  answer: Record<string, unknown>
  post(message: unknown): void
  /** Each message after the answer, in order; `null` once the port is gone. */
  listen(listener: (message: Record<string, unknown> | null) => void): void
  close(): void
}

/** Opens a port, sends `first`, and resolves with imux's answer; rejects with its error. */
export function openNative(first: unknown): Promise<NativePort> {
  return new Promise((resolve, reject) => {
    let port: browser.Runtime.Port
    try {
      port = browser.runtime.connectNative(HOST)
    } catch (err) {
      return reject(err as Error)
    }
    const queue: (Record<string, unknown> | null)[] = []
    let listener: ((message: Record<string, unknown> | null) => void) | null = null
    let answered = false
    const deliver = (m: Record<string, unknown> | null): void => (listener ? listener(m) : void queue.push(m))
    port.onMessage.addListener((raw: unknown) => {
      const message = (raw ?? {}) as Record<string, unknown>
      if (answered) return deliver(message)
      answered = true
      if ('error' in message) {
        port.disconnect()
        return reject(new Error(String(message.error)))
      }
      resolve({
        answer: message,
        post: (m) => port.postMessage(m),
        listen: (l) => {
          listener = l
          for (const m of queue.splice(0)) l(m)
        },
        close: () => port.disconnect(),
      })
    })
    port.onDisconnect.addListener((p) => {
      const why = (p.error as { message?: string } | undefined)?.message ?? 'imux closed the connection'
      if (!answered) reject(new Error(why))
      else deliver(null)
    })
    port.postMessage(first)
  })
}

export function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
}

export function toBase64(bytes: Uint8Array): string {
  let text = ''
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(text)
}
