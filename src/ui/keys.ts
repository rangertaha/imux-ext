// A browser's key as crossterm has it in JSON, for the session whole: what
// `imux attach` reads from a terminal (docs/browser.md).

/** The parts of a keyboard event a key is made from. */
export interface KeyLike {
  key: string
  shiftKey: boolean
  ctrlKey: boolean
  altKey: boolean
  metaKey: boolean
}

export type CrosstermCode = string | { Char: string } | { F: number }

export interface CrosstermKey {
  Key: { code: CrosstermCode; modifiers: string; kind: 'Press'; state: '' }
}

const NAMED: Record<string, string> = {
  Enter: 'Enter',
  Backspace: 'Backspace',
  Tab: 'Tab',
  Escape: 'Esc',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Delete: 'Delete',
  Insert: 'Insert',
}

/** The key, or null for one that is no key of its own (a modifier alone, a dead key). */
export function crosstermKey(e: KeyLike): CrosstermKey | null {
  let code: CrosstermCode
  if (e.key === 'Tab' && e.shiftKey) code = 'BackTab'
  else if (NAMED[e.key]) code = NAMED[e.key]!
  else if (/^F([1-9]|1[0-2])$/.test(e.key)) code = { F: Number(e.key.slice(1)) }
  else if ([...e.key].length === 1) code = { Char: e.key }
  else return null
  // crossterm's KeyModifiers, as bitflags' serde writes them.
  const modifiers = [e.shiftKey && 'SHIFT', e.ctrlKey && 'CONTROL', e.altKey && 'ALT', e.metaKey && 'SUPER'].filter(Boolean).join(' | ')
  return { Key: { code, modifiers, kind: 'Press', state: '' } }
}

/** Whether a key is the browser's paste: left to it, the text comes as a paste. */
export function isPaste(e: KeyLike): boolean {
  const k = e.key.toLowerCase()
  return ((e.ctrlKey || e.metaKey) && k === 'v') || (e.shiftKey && e.key === 'Insert')
}
