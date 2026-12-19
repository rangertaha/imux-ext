// Pieces the pages are built of, drawn as imux draws: panes with a rounded
// border and a title in it, the focused one in the focused colour.

import { StrictMode, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { useTheme } from './common.js'
import type { Status } from '../imux/session.js'

/** Draws `page` in #root, in the session's theme. */
export function mount(page: ReactNode): void {
  const root = document.getElementById('root')
  if (!root) throw new Error('missing #root')
  createRoot(root).render(
    <StrictMode>
      <Themed>{page}</Themed>
    </StrictMode>,
  )
}

function Themed({ children }: { children: ReactNode }): ReactNode {
  useTheme()
  return children
}

/** A pane: a box with its title in the top border. */
export function Pane({
  title,
  focused = false,
  actions,
  className = '',
  children,
}: {
  title: ReactNode
  focused?: boolean
  actions?: ReactNode
  className?: string
  children: ReactNode
}): ReactNode {
  return (
    <section className={`pane ${focused ? 'focused' : ''} ${className}`}>
      <header>
        <span className="title">{title}</span>
        {actions ? <span className="actions">{actions}</span> : null}
      </header>
      <div className="body">{children}</div>
    </section>
  )
}

/** The session the browser is in, as a chip: its state's colour and words. */
export function SessionChip({ status }: { status: Status | undefined }): ReactNode {
  if (!status) return <span className="chip">…</span>
  const words: Record<Status['state'], string> = {
    on: `${status.service ?? 'browser'} in ${status.session ?? '0'}`,
    connecting: 'joining…',
    missing: 'imux not installed',
    off: 'not joined',
  }
  return (
    <span className={`chip ${status.state}`} title={status.error ?? ''}>
      <span className="dot" />
      {words[status.state]}
    </span>
  )
}

/** What the browser needs before it can join, when imux's native host is missing. */
export function InstallHelp(): ReactNode {
  return (
    <div className="help">
      <p>The browser joins your imux session through imux. Install imux, then let the browsers reach it:</p>
      <pre>imux browser install</pre>
      <p className="muted">
        imux's deb, rpm and Windows packages do this for every user. A browser from a Snap or Flatpak can't start programs outside
        it: use one from your distribution or the browser's own site.
      </p>
    </div>
  )
}

export function Kind({ kind }: { kind: string }): ReactNode {
  return <span className={`kind ${kind}`}>{kind === 'action' ? 'A' : 'E'}</span>
}
