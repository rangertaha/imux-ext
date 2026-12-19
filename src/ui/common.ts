// What the extension's pages share: asking the background, hearing what it
// tells, and the session's theme on the page.

import { useCallback, useEffect, useRef, useState } from 'react'
import browser from 'webextension-polyfill'
import type { Answer, Ask, Tell } from '../shared/messages.js'
import { isLight, type Theme } from '../shared/themes.js'

/** Asks the background; throws its error. */
export async function ask<T>(message: Ask): Promise<T> {
  const answer = (await browser.runtime.sendMessage(message)) as Answer<T> | undefined
  if (!answer) throw new Error('the background did not answer')
  if (!answer.ok) throw new Error(answer.error)
  return answer.value
}

export function json(value: unknown): string {
  return JSON.stringify(value, null, 2) ?? 'undefined'
}

export function when(ms: number): string {
  return new Date(ms).toLocaleString()
}

/** Calls `listener` with what the background tells, while mounted. */
export function useTell(listener: (message: Tell) => void): void {
  const latest = useRef(listener)
  useEffect(() => {
    latest.current = listener
  })
  useEffect(() => {
    const heard = (raw: unknown): undefined => {
      if (raw && typeof raw === 'object' && 'tell' in raw) latest.current(raw as Tell)
      return undefined
    }
    browser.runtime.onMessage.addListener(heard)
    return () => browser.runtime.onMessage.removeListener(heard)
  }, [])
}

/** What `load` gives, loaded again by `reload` and whenever one of `on` is told. */
export function useLoad<T>(load: () => Promise<T>, on: Tell['tell'][] = []): { value: T | undefined; error: string | null; reload: () => void } {
  const [value, setValue] = useState<T>()
  const [error, setError] = useState<string | null>(null)
  const latest = useRef(load)
  useEffect(() => {
    latest.current = load
  })
  const reload = useCallback(() => {
    latest.current().then(
      (v) => {
        setValue(v)
        setError(null)
      },
      (err: Error) => setError(err.message),
    )
  }, [])
  useEffect(reload, [reload])
  useTell((m) => {
    if (on.includes(m.tell)) reload()
  })
  return { value, error, reload }
}

/** The page drawn in the session's theme: imux's colours as CSS variables. */
export function useTheme(): Theme | undefined {
  const { value } = useLoad(() => ask<Theme>({ ask: 'imux.theme' }), ['imux.theme'])
  useEffect(() => {
    if (value) applyTheme(value)
  }, [value])
  return value
}

export function applyTheme(theme: Theme): void {
  const root = document.documentElement
  for (const [key, colour] of Object.entries(theme)) {
    if (typeof colour === 'string' && colour.startsWith('#')) root.style.setProperty(`--${key}`, colour)
  }
  root.style.colorScheme = isLight(theme.ground) ? 'light' : 'dark'
  root.dataset['theme'] = theme.name
}
