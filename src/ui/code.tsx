// CodeMirror in a React page, in the session's colours: the code is an
// async function's body, its syntax checked as the page's runtime meets it.

import { useEffect, useImperativeHandle, useRef, type ReactNode, type Ref } from 'react'
import { EditorView, basicSetup } from 'codemirror'
import { javascript } from '@codemirror/lang-javascript'
import { linter, lintGutter, type Diagnostic } from '@codemirror/lint'
import { EditorState } from '@codemirror/state'
import { parse } from 'acorn'

export interface CodeHandle {
  get(): string
  /** Puts `code` in place of what is there: no change is told for it. */
  set(code: string): void
}

function syntax(view: EditorView): Diagnostic[] {
  const code = view.state.doc.toString()
  try {
    parse(code, { ecmaVersion: 'latest', sourceType: 'script', allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true })
    return []
  } catch (err) {
    const pos = (err as { pos?: number }).pos ?? 0
    return [{ from: pos, to: Math.min(code.length, pos + 1), severity: 'error', message: (err as Error).message }]
  }
}

/** The theme's colours, through the page's CSS variables: a new theme needs no new editor. */
const colours = EditorView.theme({
  '&': { color: 'var(--text)', backgroundColor: 'var(--ground)', height: '100%' },
  '.cm-content': { caretColor: 'var(--focused)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--focused)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: 'var(--tabs)' },
  '.cm-activeLine': { backgroundColor: 'var(--column)' },
  '.cm-gutters': { backgroundColor: 'var(--ground)', color: 'var(--muted)', borderRight: '1px solid var(--unfocused)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--column)', color: 'var(--text)' },
  '.cm-tooltip': { backgroundColor: 'var(--heading)', color: 'var(--text)', border: '1px solid var(--unfocused)' },
})

export function Code({ handle, onChange }: { handle: Ref<CodeHandle>; onChange: () => void }): ReactNode {
  const parent = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const quiet = useRef(false)
  const changed = useRef(onChange)
  useEffect(() => {
    changed.current = onChange
  })

  useEffect(() => {
    const editor = new EditorView({
      parent: parent.current!,
      state: EditorState.create({
        doc: '',
        extensions: [
          basicSetup,
          javascript(),
          lintGutter(),
          linter(syntax),
          colours,
          EditorView.updateListener.of((u) => {
            if (u.docChanged && !quiet.current) changed.current()
          }),
        ],
      }),
    })
    view.current = editor
    return () => {
      editor.destroy()
      view.current = null
    }
  }, [])

  useImperativeHandle(handle, () => ({
    get: () => view.current?.state.doc.toString() ?? '',
    set: (code: string) => {
      const editor = view.current
      if (!editor) return
      quiet.current = true
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: code } })
      quiet.current = false
    },
  }))

  return <div className="code" ref={parent} />
}
