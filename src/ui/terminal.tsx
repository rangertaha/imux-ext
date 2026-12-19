// Terminals in the browser: a pane of the session, drawn from its output
// stream and typed into through its input; or the session whole, as
// `imux attach` draws it. Off until Options turns it on.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Terminal, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import browser from 'webextension-polyfill'
import { ask, useLoad, useTheme } from './common.js'
import { crosstermKey, isPaste } from './keys.js'
import { fromBase64, openNative, toBase64, type NativePort } from './native.js'
import { Pane, mount } from './parts.js'
import { load, type Settings } from '../shared/settings.js'
import type { Theme } from '../shared/themes.js'

interface PaneInfo {
  pane: number
  title?: string
  name?: string
  kind?: string
  focused?: boolean
}

interface Screen {
  pane: number
  ansi: string
  bytes: number
  size: [number, number]
}

const FONT = "ui-monospace, 'JetBrains Mono', 'Cascadia Code', 'DejaVu Sans Mono', monospace"

/** The session's colours for a terminal: its own where imux gives them, else the pages'. */
function xtermTheme(t: Theme | undefined): ITheme {
  if (!t) return {}
  return {
    background: t.terminal?.background ?? t.ground,
    foreground: t.terminal?.foreground ?? t.text,
    cursor: t.terminal?.cursor ?? t.focused,
    cursorAccent: t.ground,
    selectionBackground: t.tabs,
  }
}

/** Where things stand, in words, under the terminal. */
type Line = { ok: boolean; text: string }

function useXterm(theme: Theme | undefined, fit: boolean): { box: React.RefObject<HTMLDivElement | null>; term: React.RefObject<Terminal | null>; fitter: React.RefObject<FitAddon | null> } {
  const box = useRef<HTMLDivElement>(null)
  const term = useRef<Terminal | null>(null)
  const fitter = useRef<FitAddon | null>(null)
  useEffect(() => {
    const t = new Terminal({ fontFamily: FONT, fontSize: 13, scrollback: 5000, allowProposedApi: false })
    const f = new FitAddon()
    t.loadAddon(f)
    t.open(box.current!)
    if (fit) f.fit()
    term.current = t
    fitter.current = f
    return () => {
      t.dispose()
      term.current = null
    }
  }, [fit])
  useEffect(() => {
    if (term.current) term.current.options.theme = xtermTheme(theme)
  }, [theme])
  return { box, term, fitter }
}

/** One pane: its screen as it is, then what it writes; keys typed into it; its size followed. */
function PaneView({ session, pane, theme }: { session: string | null; pane: number; theme: Theme | undefined }): ReactNode {
  const { box, term } = useXterm(theme, false)
  const [line, setLine] = useState<Line>({ ok: true, text: 'connecting…' })

  useEffect(() => {
    const t = term.current
    if (!t) return
    t.reset()
    const ports: NativePort[] = []
    let gone = false
    const stream = (name: string, send = false) => openNative({ stream: { session, pane, name, send } })

    void (async () => {
      try {
        // The stream first, then the screen: what the screen holds is skipped in the stream.
        const output = await stream('output')
        ports.push(output)
        if (gone) return output.close()
        const offset = Number((output.answer.ok as { offset?: number } | undefined)?.offset ?? 0)
        const held: Uint8Array[] = []
        let painted = false
        let skip = 0
        const paint = (chunk: Uint8Array): void => {
          if (skip > 0) {
            if (chunk.length <= skip) return void (skip -= chunk.length)
            chunk = chunk.subarray(skip)
            skip = 0
          }
          t.write(chunk)
        }
        output.listen((m) => {
          if (m === null || m.eof) return setLine({ ok: false, text: 'the pane closed' })
          if (typeof m.b !== 'string') return
          const bytes = fromBase64(m.b)
          if (painted) paint(bytes)
          else held.push(bytes)
        })
        const screen = (await ask<Screen>({ ask: 'imux.read', method: 'pane.read', params: { pane, ansi: true } })) as Screen
        t.resize(screen.size[1], screen.size[0])
        t.write(screen.ansi)
        skip = Math.max(0, screen.bytes - offset)
        for (const chunk of held.splice(0)) paint(chunk)
        painted = true

        const input = await stream('input', true)
        ports.push(input)
        const encoder = new TextEncoder()
        t.onData((data) => input.post({ b: toBase64(encoder.encode(data)) }))
        t.onBinary((data) => input.post({ b: toBase64(Uint8Array.from(data, (c) => c.charCodeAt(0))) }))

        const events = await stream('events')
        ports.push(events)
        events.listen((m) => {
          const e = (m?.line ?? null) as { event?: string; rows?: number; cols?: number; title?: string; code?: number } | null
          if (!e) return
          if (e.event === 'resize' && e.rows && e.cols) t.resize(e.cols, e.rows)
          else if (e.event === 'title' && e.title) document.title = `${e.title} · imux`
          else if (e.event === 'exit') setLine({ ok: false, text: `its program ended${e.code !== undefined ? ` (${e.code})` : ''}` })
        })
        setLine({ ok: true, text: `pane ${pane}, ${screen.size[0]}×${screen.size[1]}: its size is the layout's` })
        t.focus()
      } catch (err) {
        setLine({ ok: false, text: (err as Error).message })
      }
    })()
    return () => {
      gone = true
      for (const p of ports) p.close()
    }
  }, [session, pane, term])

  return (
    <>
      <div className="term fixed" ref={box} />
      <small className={line.ok ? 'muted' : 'problems'}>{line.text}</small>
    </>
  )
}

/** The session whole, as `imux attach` draws it at this page's size; keys and pastes go to it. */
function SessionView({ session, theme }: { session: string | null; theme: Theme | undefined }): ReactNode {
  const { box, term, fitter } = useXterm(theme, true)
  const [line, setLine] = useState<Line>({ ok: true, text: 'attaching…' })

  useEffect(() => {
    const t = term.current
    const f = fitter.current
    if (!t || !f) return
    let port: NativePort | null = null
    let gone = false
    const size = (): [number, number] => [t.rows, t.cols]

    void openNative({ attach: { session, size: size(), read_only: false, view: null } }).then(
      (p) => {
        if (gone) return p.close()
        port = p
        setLine({ ok: true, text: `attached to ${String((p.answer.ok as { session?: string } | undefined)?.session ?? session ?? '0')}` })
        p.listen((m) => {
          if (m === null) return setLine({ ok: false, text: 'detached' })
          if (typeof m.b === 'string') t.write(fromBase64(m.b))
          else if ('exit' in m) setLine({ ok: false, text: `let go: ${String(m.exit)}` })
        })
        t.focus()
      },
      (err: Error) => setLine({ ok: false, text: err.message }),
    )

    // Keys go as crossterm's events, not as bytes: what xterm.js would type is not sent.
    t.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return false
      if (isPaste(e)) return false
      const key = crosstermKey(e)
      if (key && port) {
        e.preventDefault()
        port.post({ event: key })
      }
      return false
    })
    const pasted = (e: ClipboardEvent): void => {
      const text = e.clipboardData?.getData('text/plain') ?? ''
      e.preventDefault()
      e.stopPropagation()
      if (text && port) port.post({ event: { Paste: text } })
    }
    t.textarea?.addEventListener('paste', pasted, true)

    let timer: ReturnType<typeof setTimeout> | undefined
    const resized = new ResizeObserver(() => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        f.fit()
        port?.post({ resize: size() })
      }, 100)
    })
    resized.observe(box.current!)

    return () => {
      gone = true
      clearTimeout(timer)
      resized.disconnect()
      t.textarea?.removeEventListener('paste', pasted, true)
      port?.close()
    }
  }, [session, term, fitter, box])

  return (
    <>
      <div className="term fill" ref={box} />
      <small className={line.ok ? 'muted' : 'problems'}>{line.text}</small>
    </>
  )
}

type Shown = { kind: 'session' } | { kind: 'pane'; pane: number }

function shownFromUrl(): Shown {
  const pane = new URLSearchParams(location.search).get('pane')
  return pane && /^\d+$/.test(pane) ? { kind: 'pane', pane: Number(pane) } : { kind: 'session' }
}

function Terminals({ settings }: { settings: Settings }): ReactNode {
  const theme = useTheme()
  const session = settings.session || null
  const [shown, setShown] = useState<Shown>(shownFromUrl)
  const panes = useLoad(() => ask<PaneInfo[]>({ ask: 'imux.read', method: 'pane.list', params: {} }), ['imux.changed'])

  useEffect(() => {
    const t = setInterval(panes.reload, 5000)
    return () => clearInterval(t)
  }, [panes.reload])

  const show = (next: Shown): void => {
    setShown(next)
    history.replaceState(null, '', next.kind === 'pane' ? `?pane=${next.pane}` : '?')
  }

  return (
    <div className="terminals">
      <Pane title="Session" className="side">
        <ul className="list scripts">
          <li className={shown.kind === 'session' ? 'on' : ''} onClick={() => show({ kind: 'session' })}>
            <span className="grow">The whole session</span>
          </li>
          {panes.value
            ?.filter((p) => !p.kind || p.kind === 'terminal')
            .map((p) => (
              <li key={p.pane} className={shown.kind === 'pane' && shown.pane === p.pane ? 'on' : ''} onClick={() => show({ kind: 'pane', pane: p.pane })}>
                <span className="kind action">{p.pane}</span>
                <span className="grow">{p.name || p.title || `pane ${p.pane}`}</span>
                {p.focused ? <small className="muted">focused</small> : null}
              </li>
            ))}
        </ul>
        {panes.error ? <p className="problems">{panes.error}</p> : null}
      </Pane>
      <Pane title={shown.kind === 'session' ? `Session ${session ?? '0'}` : `Pane ${shown.pane}`} focused className="main">
        {shown.kind === 'session' ? (
          <SessionView key="session" session={session} theme={theme} />
        ) : (
          <PaneView key={`pane-${shown.pane}`} session={session} pane={shown.pane} theme={theme} />
        )}
      </Pane>
    </div>
  )
}

function Page(): ReactNode {
  const [settings, setSettings] = useState<Settings>()
  useEffect(() => {
    void load().then(setSettings)
  }, [])
  if (!settings) return null
  if (!settings.terminals) {
    return (
      <div className="options">
        <Pane title="Terminals are off" focused>
          <p>A terminal here can type into your session's shells. Turn it on in Options, under Terminals.</p>
          <button className="primary" onClick={() => void browser.runtime.openOptionsPage()}>
            Options
          </button>
        </Pane>
      </div>
    )
  }
  return <Terminals settings={settings} />
}

mount(<Page />)
