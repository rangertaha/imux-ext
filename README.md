# imux-ext

[![CI](https://github.com/rangertaha/imux-ext/actions/workflows/ci.yml/badge.svg)](https://github.com/rangertaha/imux-ext/actions/workflows/ci.yml)
[![License: GPL-3.0-or-later](https://img.shields.io/badge/license-GPL--3.0--or--later-blue.svg)](LICENSE)
[![Firefox 140+](https://img.shields.io/badge/Firefox-140%2B-FF7139?logo=firefoxbrowser&logoColor=white)](manifest/firefox.json)
[![Chrome 138+](https://img.shields.io/badge/Chrome-138%2B-4285F4?logo=googlechrome&logoColor=white)](manifest/chrome.json)
[![FDC3 2.2](https://img.shields.io/badge/FDC3-2.2-0086bf)](https://fdc3.finos.org/)

**The browser in your [imux](https://github.com/rangertaha/imux) session.**
A Firefox and Chrome extension that joins your imux session through imux's
native host, runs scripts in the pages whose URL they match, shares the
session's FDC3 channels and intents with web pages, and shows the session's
terminals in a browser tab, all in your session's colours.

- **Actions**: JavaScript that clicks, fills forms, waits for elements and
  returns a result. Run from the toolbar, from imux
  (`imux call browser.firefox.script.run '{"id":"…"}'`), or as the handler
  of an FDC3 intent raised anywhere in the session.
- **Emitters**: JavaScript that collects what a page shows and sends it to an
  FDC3 channel, a session topic, or a named stream imux reads. Each runs on
  triggers: page load, URL change, a DOM change, an interval, or an event
  (tabs, session topics, FDC3 contexts).
- **Scripts target URLs by regular expression**, live in the browser's
  database with their past versions, and are written in an editor with a
  tester that runs unsaved code in any open tab. imux can list, read, change
  and run them, with a version check so neither side overwrites the other.
- **FDC3**: pages you choose, by a pattern that starts with their origin
  (`^https://app\.example\.com/`), get `window.fdc3`. Its user channels and
  intents are the session's own, so a page, a terminal pane and a script
  share one set.
- **Terminals**: a tab that shows one pane (its screen, then what it writes,
  and what you type) or the whole session as `imux attach` draws it. Off
  until you turn it on in Options.

## Install

1. **imux**, with its native host. imux's deb, rpm and Windows packages put
   the host's manifest where every user's Firefox, Chrome, Chromium and Edge
   look for it. Otherwise, as yourself:

   ```console
   $ imux browser install
   ```

   A browser from a Snap or Flatpak can't start programs outside its
   sandbox: use one from your distribution or the browser's own site.

2. **The extension.** Build it (Node 22 or later):

   ```console
   $ make            # dist/firefox and dist/chrome
   $ make package    # dist/packages/imux-ext-VERSION-{firefox,chrome,source}.zip
   ```

   - **Firefox**: `about:debugging` → This Firefox → Load Temporary Add-on →
     `dist/firefox/manifest.json`. Or `make run-firefox` for a fresh profile.
   - **Chrome**: `chrome://extensions` → Developer mode → Load unpacked →
     `dist/chrome`. Then, in the extension's details, turn on **Allow User
     Scripts**. The build pins the extension's id
     (`mjmdhbncipnlnnlfnjedonmkpepdicdg`), the one imux's host allows.

3. **A session.** Start `imux`. The browser joins session `0` unless Options
   names another, as `browser.firefox` or `browser.chrome` (the name is yours
   to change). The toolbar popup shows the session it is in.

Then open **Options** and press **Allow**: scripts need the `userScripts`
permission (Firefox asks; Chrome has the switch) and access to sites.

## What imux may do

imux's host holds the browser to an `operator`: its calls into the session
act as one, it publishes only its own topics, and it provides only
`browser.NAME.*`. Calls into the browser come from the session's services
and, through imux's mesh, from other machines, each with its caller's role.
Three switches in Options turn off editing scripts, running them (and
opening and closing tabs), and reading pages, whatever the role. Every call
is kept in the list at the foot of Options.

| method | role | does |
|---|---|---|
| `browser.NAME.info`, `.methods` | viewer | the browser, its switches, its methods |
| `browser.NAME.script.list` / `get` / `versions` | viewer | scripts (`get` with `{"id"}`) |
| `browser.NAME.script.matching` | viewer | the scripts a URL runs (`{"url"}`) |
| `browser.NAME.script.put` | operator | makes or changes one: `{"script":{…},"version":N}` refuses unless it is at N |
| `browser.NAME.script.delete` | operator | `{"id"}` |
| `browser.NAME.script.run` | operator | runs an action: `{"id","params"?,"tab"?}` |
| `browser.NAME.script.test` | operator | runs code unsaved: `{"code","tab","params"?}` (editing and running both on) |
| `browser.NAME.stream.list` / `read` | viewer | what emitters kept: `{"name","since"?}` |
| `browser.NAME.tabs` | viewer | open tabs |
| `browser.NAME.open` / `focus` / `close` | operator | `{"url"}`, `{"tab"}` |
| `browser.NAME.read` / `screenshot` | operator | a tab's text, or its picture (off unless allowed) |

Events it publishes in the session: `browser.NAME.tab.opened`,
`.tab.closed`, `.tab.navigated`, `.script.changed`, and each emitter's
`topic`. They stay in the session; list a topic under `share` in imux's
`mesh.toml` for it to reach other machines.

The terminal page reads the session (`pane.list`, `pane.read`) and opens a
pane's streams, or attaches, through ports of its own to imux's host. Only
the extension's own page can: web pages and callers through imux never
reach it.

## Scripts

A script is the body of an async function given `imux`:

```js
// An action for ^https://github\.com/.*/pulls
await imux.waitFor('.js-issue-row')
return imux.all('.js-issue-row a.Link--primary').map((a) => ({ title: a.textContent.trim(), url: a.href }))
```

| helper | |
|---|---|
| `imux.params` | what the caller passed |
| `imux.event` | the trigger that ran an emitter: `{name, data}` |
| `imux.waitFor(sel, {timeout, visible})` | the element, once it is there |
| `imux.query(sel)`, `imux.all(sel)`, `imux.text(sel)` | reading the page |
| `imux.click(sel)`, `imux.fill(sel, value)`, `imux.select(sel, value)`, `imux.press(key, sel?)` | acting on it |
| `imux.emit(data, dest?)` | sends to the script's destinations (or `dest`) |
| `imux.on(name, fn)` | an event while the page is open: `tabs.activated`, `imux:TOPIC` (a session topic taken in Options), `fdc3:TYPE` |
| `imux.log(…)`, `imux.warn(…)`, `imux.sleep(ms)` | |

Scripts run in the browser's user-script world: apart from the page's own
scripts and its CSP, with the page's DOM.

## Develop

```console
$ make check        # tsc, build, eslint, web-ext lint, vitest
$ make watch        # rebuild on change
$ make help
```

CI runs only on release tags and by hand; `make check` is what to run before
pushing.

## License

Copyright (C) 2026 Rangertaha

imux-ext is free software: you can redistribute it and/or modify it under
the terms of the [GNU General Public License](LICENSE) as published by the
Free Software Foundation, either version 3 of the License, or (at your
option) any later version. It is distributed in the hope that it will be
useful, but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
