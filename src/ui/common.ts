import browser from 'webextension-polyfill'
import type { Answer, Ask, Tell } from '../shared/messages.js'

/** Asks the background; throws its error. */
export async function ask<T>(message: Ask): Promise<T> {
  const answer = (await browser.runtime.sendMessage(message)) as Answer<T> | undefined
  if (!answer) throw new Error('the background did not answer')
  if (!answer.ok) throw new Error(answer.error)
  return answer.value
}

export function onTell(listener: (message: Tell) => void): void {
  browser.runtime.onMessage.addListener((raw: unknown) => {
    if (raw && typeof raw === 'object' && 'tell' in raw) listener(raw as Tell)
    return undefined
  })
}

export function $<T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T {
  const el = root.querySelector<T>(selector)
  if (!el) throw new Error(`missing ${selector}`)
  return el
}

/** An element with attributes and children, text escaped. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | boolean | ((e: Event) => void)> = {},
  ...children: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (typeof value === 'function') el.addEventListener(key.replace(/^on/, ''), value)
    else if (value === true) el.setAttribute(key, '')
    else if (value !== false) el.setAttribute(key, value)
  }
  for (const child of children) if (child !== null && child !== undefined && child !== false) el.append(child)
  return el
}

export function json(value: unknown): string {
  return JSON.stringify(value, null, 2) ?? 'undefined'
}

export function when(ms: number): string {
  return new Date(ms).toLocaleString()
}
