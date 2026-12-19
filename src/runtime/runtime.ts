// The runtime put in pages as a user script (the USER_SCRIPT world: apart
// from the page's own scripts, and not bound by its CSP). It asks the
// background for the scripts whose URL patterns match this page, runs
// emitters on their triggers and actions when asked, and gives each the
// `imux` helpers.

import type { Destination, Trigger } from '../scripts/model.js'
import { RUNTIME_PORT, type FromPage, type LogLine, type PageScript, type ToPage } from '../shared/messages.js'

interface Port {
  postMessage(message: unknown): void
  onMessage: { addListener(listener: (message: unknown) => void): void }
  onDisconnect: { addListener(listener: () => void): void }
}

declare const browser: { runtime: { connect(info: { name: string }): Port } } | undefined
declare const chrome: { runtime: { connect(info: { name: string }): Port } } | undefined

type Compiled = (imux: Helpers) => Promise<unknown>

interface Loaded {
  script: PageScript
  run: Compiled
  stop: (() => void)[]
}

interface Helpers {
  params: unknown
  event: { name: string; data: unknown } | null
  waitFor(selector: string, options?: { timeout?: number; visible?: boolean }): Promise<Element>
  query(selector: string): Element | null
  all(selector: string): Element[]
  text(selector: string): string | null
  click(selector: string | Element): Promise<Element>
  fill(selector: string | Element, value: string): Promise<Element>
  select(selector: string | Element, value: string): Promise<Element>
  press(key: string, selector?: string | Element): Promise<void>
  sleep(ms: number): Promise<void>
  emit(data: unknown, dest?: Destination): void
  log(...args: unknown[]): void
  warn(...args: unknown[]): void
  on(name: string, listener: (data: unknown) => void): void
}

const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (
  ...args: string[]
) => Compiled

const marker = '__imuxRuntime'
const MOST_INTERVAL = 2 ** 31 - 1

function main(): void {
  const scope = globalThis as unknown as Record<string, unknown>
  if (scope[marker]) return
  scope[marker] = true

  const runtime = (typeof browser !== 'undefined' ? browser : chrome)?.runtime
  if (!runtime) {
    scope[marker] = false
    return
  }
  let port: Port | null = null
  let retries = 0
  const loaded = new Map<string, Loaded>()
  /** `imux.on` listeners, each its script's: they go when it does. */
  const listeners = new Set<{ id: string; name: string; fn: (data: unknown) => void }>()
  /** The scripts whose `load` triggers fired in this document, by id and version. */
  const fired = new Set<string>()
  /** The URL it moved to without loading, until the scripts for it come. */
  let movedTo: string | null = null

  const send = (message: FromPage): void => {
    try {
      port?.postMessage(message)
    } catch {
      // The background is gone for now; the port's disconnect brings it back.
    }
  }
  const hello = (): void => send({ t: 'hello', href: location.href })
  const announce = (): void => send({ t: 'listen', names: [...new Set([...listeners].map((l) => l.name))] })
  const logError = (id: string, err: unknown): void =>
    send({ t: 'log', id, line: { level: 'error', text: describe(err), atMs: Date.now() } })

  function helpers(id: string, params: unknown, logs: LogLine[] | null, runId?: string, event: Helpers['event'] = null, test = false): Helpers {
    const line = (level: LogLine['level'], args: unknown[]): void => {
      const text = args.map((a) => (typeof a === 'string' ? a : safeJson(a))).join(' ')
      const entry: LogLine = { level, text, atMs: Date.now() }
      if (logs) logs.push(entry)
      else send({ t: 'log', id, line: entry, ...(runId ? { runId } : {}) })
    }
    const element = (target: string | Element): Element => {
      if (typeof target !== 'string') return target
      const found = document.querySelector(target)
      if (!found) throw new Error(`nothing matches ${target}`)
      return found
    }
    return {
      params,
      event,
      waitFor: (selector, options = {}) => waitFor(selector, options.timeout ?? 10_000, options.visible ?? false),
      query: (selector) => document.querySelector(selector),
      all: (selector) => [...document.querySelectorAll(selector)],
      text: (selector) => document.querySelector(selector)?.textContent?.trim() ?? null,
      async click(target) {
        const el = element(target)
        el.scrollIntoView({ block: 'center' })
        ;(el as HTMLElement).click()
        return el
      },
      async fill(target, value) {
        const el = element(target) as HTMLInputElement | HTMLTextAreaElement
        el.focus()
        setValue(el, value)
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
        return el
      },
      async select(target, value) {
        const el = element(target) as HTMLSelectElement
        el.value = value
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
        return el
      },
      async press(key, target) {
        const el = target ? element(target) : (document.activeElement ?? document.body)
        for (const type of ['keydown', 'keypress', 'keyup']) {
          el.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true, cancelable: true }))
        }
      },
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      emit(data, dest) {
        send({ t: 'emit', id, data: plain(data), ...(dest ? { dest } : {}), ...(runId ? { runId } : {}), ...(test ? { test } : {}) })
      },
      log: (...args) => line('log', args),
      warn: (...args) => line('warn', args),
      on(name, fn) {
        // A tester's run is unsaved code: what it listens for would outlive it.
        if (test) throw new Error('imux.on is for saved scripts')
        listeners.add({ id, name, fn })
        announce()
      },
    }
  }

  function compile(code: string): Compiled {
    return new AsyncFunction('imux', `"use strict";\n${code}\n//# sourceURL=imux-script.js`)
  }

  async function fire(item: Loaded, event: Helpers['event']): Promise<void> {
    try {
      await item.run(helpers(item.script.id, {}, null, undefined, event))
    } catch (err) {
      logError(item.script.id, err)
    }
  }

  function arm(item: Loaded): void {
    for (const trigger of item.script.triggers) item.stop.push(...armOne(item, trigger))
  }

  function armOne(item: Loaded, trigger: Trigger): (() => void)[] {
    switch (trigger.on) {
      case 'load': {
        // Once a document: not again when the background comes back.
        const key = `${item.script.id}@${item.script.version}`
        if (fired.has(key)) return []
        fired.add(key)
        void fire(item, { name: 'load', data: { href: location.href } })
        return []
      }
      case 'url':
        return [] // fired once the scripts for the new URL come
      case 'interval': {
        const ms = Math.min(MOST_INTERVAL, Math.max(250, trigger.ms))
        const timer = setInterval(() => void fire(item, { name: 'interval', data: null }), ms)
        return [() => clearInterval(timer)]
      }
      case 'mutation': {
        try {
          document.querySelector(trigger.selector)
        } catch (err) {
          logError(item.script.id, err)
          return []
        }
        let pending = false
        const observer = new MutationObserver(() => {
          if (pending || !document.querySelector(trigger.selector)) return
          pending = true
          // Many changes at once are one run.
          setTimeout(() => {
            pending = false
            void fire(item, { name: 'mutation', data: { selector: trigger.selector } })
          }, 100)
        })
        observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true })
        return [() => observer.disconnect()]
      }
      case 'event':
        return [] // fired when the background sends one
    }
  }

  function unload(id: string): void {
    const item = loaded.get(id)
    if (item) for (const stop of item.stop) stop()
    loaded.delete(id)
    let dropped = false
    for (const l of listeners) {
      if (l.id === id) {
        listeners.delete(l)
        dropped = true
      }
    }
    if (dropped) announce()
  }

  function load(scripts: PageScript[]): void {
    for (const [id, item] of loaded) {
      const next = scripts.find((s) => s.id === id)
      if (!next || next.version !== item.script.version) unload(id)
    }
    for (const script of scripts) {
      if (loaded.has(script.id)) continue
      let run: Compiled
      try {
        run = compile(script.code)
      } catch (err) {
        logError(script.id, err)
        continue
      }
      const item: Loaded = { script, run, stop: [] }
      loaded.set(script.id, item)
      if (script.kind === 'emitter') arm(item)
    }
    // Moved to a new URL: its `url` triggers fire for the scripts it has now.
    if (movedTo !== null) {
      const href = movedTo
      movedTo = null
      for (const item of loaded.values()) {
        if (item.script.kind === 'emitter' && item.script.triggers.some((t) => t.on === 'url')) {
          void fire(item, { name: 'url', data: { href } })
        }
      }
    }
  }

  async function run(message: Extract<ToPage, { t: 'run' }>): Promise<void> {
    const logs: LogLine[] = []
    const test = message.code !== undefined
    try {
      const compiled = message.code !== undefined ? compile(message.code) : loaded.get(message.id)?.run
      if (!compiled) throw new Error(`${message.id} is not loaded in this page`)
      const value = await compiled(helpers(message.id, message.params ?? {}, logs, message.runId, null, test))
      send({ t: 'result', runId: message.runId, ok: true, value: plain(value), logs })
    } catch (err) {
      send({ t: 'result', runId: message.runId, ok: false, error: describe(err), logs })
    }
  }

  function heard(raw: unknown): void {
    const message = raw as ToPage
    switch (message.t) {
      case 'scripts':
        retries = 0
        load(message.scripts)
        break
      case 'run':
        void run(message)
        break
      case 'event': {
        for (const item of loaded.values()) {
          if (item.script.kind !== 'emitter') continue
          if (item.script.triggers.some((t) => t.on === 'event' && t.name === message.name)) {
            void fire(item, { name: message.name, data: message.data })
          }
        }
        for (const l of listeners) {
          if (l.name !== message.name) continue
          try {
            l.fn(message.data)
          } catch (err) {
            logError(l.id, err)
          }
        }
        break
      }
    }
  }

  // The background may sleep (a service worker, an event page) and drop the
  // port: the runtime connects again, which wakes it, and gets its scripts
  // anew. If the extension itself is gone, connecting throws and it stops.
  function connect(): void {
    let next: Port
    try {
      next = runtime!.connect({ name: RUNTIME_PORT })
    } catch {
      stop()
      return
    }
    port = next
    next.onMessage.addListener(heard)
    next.onDisconnect.addListener(() => {
      if (port !== next) return
      port = null
      for (const id of [...loaded.keys()]) unload(id)
      retries = Math.min(retries + 1, 6)
      setTimeout(connect, 250 * 2 ** retries)
    })
    hello()
    if (listeners.size > 0) announce()
  }

  // A page that changes its URL without loading (history.pushState): its
  // scripts are asked for again, and `url` triggers fire when they come.
  let href = location.href
  const watch = (): void => {
    if (location.href === href) return
    href = location.href
    movedTo = href
    hello()
  }
  const watcher = setInterval(watch, 500)
  window.addEventListener('popstate', watch)
  window.addEventListener('hashchange', watch)

  function stop(): void {
    clearInterval(watcher)
    window.removeEventListener('popstate', watch)
    window.removeEventListener('hashchange', watch)
    for (const id of [...loaded.keys()]) unload(id)
    listeners.clear()
    port = null
    scope[marker] = false
  }

  connect()
}

function waitFor(selector: string, timeout: number, visible: boolean): Promise<Element> {
  const ready = (): Element | null => {
    const el = document.querySelector(selector)
    if (!el) return null
    if (visible) {
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) return null
    }
    return el
  }
  return new Promise((resolve, reject) => {
    const now = ready()
    if (now) return resolve(now)
    const observer = new MutationObserver(() => {
      const el = ready()
      if (el) {
        observer.disconnect()
        clearTimeout(timer)
        resolve(el)
      }
    })
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true })
    const timer = setTimeout(() => {
      observer.disconnect()
      reject(new Error(`${selector}: not there after ${timeout} ms`))
    }, timeout)
  })
}

/** Sets an input's value so frameworks that watch the native setter see it. */
function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = Object.getPrototypeOf(el) as object
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  if (setter) setter.call(el, value)
  else el.value = value
}

/** A value as JSON has it: elements as their outer HTML's start. */
function plain(value: unknown): unknown {
  if (value === undefined) return null
  return JSON.parse(
    JSON.stringify(value, (_, v: unknown) => {
      if (typeof Element !== 'undefined' && v instanceof Element) return v.outerHTML.slice(0, 200)
      if (v instanceof Map) return Object.fromEntries(v)
      if (v instanceof Set) return [...v]
      return v
    }) ?? 'null',
  )
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(plain(value))
  } catch {
    return String(value)
  }
}

function describe(err: unknown): string {
  if (err instanceof Error) return err.stack ? `${err.message}\n${err.stack.split('\n').slice(1, 4).join('\n')}` : err.message
  return String(err)
}

main()
