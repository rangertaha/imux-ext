import { describe, expect, it } from 'vitest'
import { crosstermKey, isPaste } from '../src/ui/keys.js'
import { fromSession, isLight, named } from '../src/shared/themes.js'

const key = (k: string, mods: Partial<Record<'shiftKey' | 'ctrlKey' | 'altKey' | 'metaKey', boolean>> = {}) => ({
  key: k,
  shiftKey: false,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  ...mods,
})

describe('keys for the session whole', () => {
  it("writes keys as crossterm's JSON", () => {
    expect(crosstermKey(key('Enter'))).toEqual({ Key: { code: 'Enter', modifiers: '', kind: 'Press', state: '' } })
    expect(crosstermKey(key('c', { ctrlKey: true }))?.Key).toMatchObject({ code: { Char: 'c' }, modifiers: 'CONTROL' })
    expect(crosstermKey(key('Tab', { shiftKey: true }))?.Key).toMatchObject({ code: 'BackTab', modifiers: 'SHIFT' })
    expect(crosstermKey(key('F5'))?.Key.code).toEqual({ F: 5 })
    expect(crosstermKey(key('Escape'))?.Key.code).toBe('Esc')
    expect(crosstermKey(key('ArrowUp', { altKey: true, ctrlKey: true }))?.Key).toMatchObject({ code: 'Up', modifiers: 'CONTROL | ALT' })
    expect(crosstermKey(key('é'))?.Key.code).toEqual({ Char: 'é' })
  })

  it('makes no key of a modifier alone, and leaves pastes to the browser', () => {
    expect(crosstermKey(key('Shift', { shiftKey: true }))).toBeNull()
    expect(crosstermKey(key('Dead'))).toBeNull()
    expect(isPaste(key('v', { ctrlKey: true }))).toBe(true)
    expect(isPaste(key('V', { ctrlKey: true, shiftKey: true }))).toBe(true)
    expect(isPaste(key('Insert', { shiftKey: true }))).toBe(true)
    expect(isPaste(key('c', { ctrlKey: true }))).toBe(false)
  })
})

describe("the session's theme", () => {
  it("takes the session's colours over its base, and leaves out transparent ones", () => {
    const theme = fromSession({
      theme: 'amber',
      colours: { focused: '#123456', bar: null, ground: '#000000', 'rule.1': '#ffffff', text: 'red' },
      terminal: { foreground: '#eeeeee', background: null, cursor: '#ff0000', ansi: null },
    })
    expect(theme).toMatchObject({ name: 'amber', focused: '#123456', ground: '#000000', unfocused: named('amber').unfocused, text: named('amber').text })
    expect(theme?.terminal).toEqual({ foreground: '#eeeeee', cursor: '#ff0000' })
  })

  it("falls back to imux's default, and tells light grounds from dark", () => {
    expect(fromSession(null)).toBeNull()
    expect(named('nope').name).toBe('tron')
    expect(isLight(named('light').ground)).toBe(true)
    expect(isLight(named('tron').ground)).toBe(false)
  })
})
