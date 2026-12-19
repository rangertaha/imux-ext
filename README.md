# imux-ext

[![CI](https://github.com/rangertaha/imux-ext/actions/workflows/ci.yml/badge.svg)](https://github.com/rangertaha/imux-ext/actions/workflows/ci.yml)
[![License: GPL-3.0-or-later](https://img.shields.io/badge/license-GPL--3.0--or--later-blue.svg)](LICENSE)
[![Firefox 140+](https://img.shields.io/badge/Firefox-140%2B-FF7139?logo=firefoxbrowser&logoColor=white)](manifest/firefox.json)
[![Chrome 138+](https://img.shields.io/badge/Chrome-138%2B-4285F4?logo=googlechrome&logoColor=white)](manifest/chrome.json)
[![FDC3 2.2](https://img.shields.io/badge/FDC3-2.2-0086bf)](https://fdc3.finos.org/)

**The browser as a node of an [imux](https://github.com/rangertaha/imux) mesh.**
A Firefox and Chrome extension that joins imux's libp2p mesh with a key of its
own, runs scripts in the pages whose URL they match, and is an FDC3 desktop
agent whose channels reach every node.

- **Actions**: JavaScript that clicks, fills forms, waits for elements and
  returns a result. Run from the toolbar, from imux
  (`imux call mesh.call '{"node":"firefox","method":"browser.script.run",…}'`),
  or as the handler of an FDC3 intent.
- **Emitters**: JavaScript that collects what a page shows and sends it to an
  FDC3 channel, a mesh topic, or a named stream imux reads. Each runs on
  triggers: page load, URL change, a DOM change, an interval, or an event
  (tabs, mesh topics, FDC3 contexts).
- **Scripts target URLs by regular expression**, live in the browser's
  database with their past versions, and are written in an editor with a
  tester that runs unsaved code in any open tab. imux can list, read, change
  and run them over the mesh, with a version check so neither side
  overwrites the other.
- **FDC3**: pages you choose, by a pattern that starts with their origin
  (`^https://app\.example\.com/`), get `window.fdc3` (user and app channels,
  intents, `fdc3Ready`). Channels travel the mesh as `fdc3.channel.*` topics,
  so a context broadcast in one browser reaches others and imux.

## Install

Build it (Node 22 or later):

```console
$ make            # dist/firefox and dist/chrome
$ make package    # dist/packages/imux-ext-VERSION-{firefox,chrome,source}.zip
```

- **Firefox**: `about:debugging` → This Firefox → Load Temporary Add-on →
  `dist/firefox/manifest.json`. Or `make run-firefox` for a fresh profile.
- **Chrome**: `chrome://extensions` → Developer mode → Load unpacked →
  `dist/chrome`. Then, in the extension's details, turn on **Allow User
  Scripts**.

Then open **Options** and press **Allow**: scripts need the `userScripts`
permission (Firefox asks; Chrome has the switch) and access to sites.

## Join a mesh

A browser cannot speak raw TCP or QUIC, so the node it joins listens on a
WebSocket too: on `127.0.0.1`, with a TLS proxy (Caddy, nginx) in front of it
for browsers on other machines. The listener came with imux's
[PR #46](https://github.com/rangertaha/imux/pull/46).

```toml
# ~/.config/imux/mesh.toml
listen = ["/ip4/0.0.0.0/udp/4001/quic-v1", "/ip4/127.0.0.1/tcp/4002/ws"]
# The browser's events this node takes: topics, not patterns.
subscribe = ["browser.tab.opened", "browser.tab.navigated", "browser.script.changed", "fdc3.channel.1"]

[peer.firefox]
id = "12D3KooW…"                        # Options shows the browser's peer id
role = "operator"
publish = ["browser.*", "fdc3.channel.*"]
```

Leave `addr` out of the browser's `[peer]`: the browser dials the node, and
the node calls it back over that connection, so **a browser is called while
it is connected** (otherwise the call fails within its 30 s). A node with a
private network key (`pnet`) does not take browsers.

In **Options**, add the node with its address and peer id
(`/ip4/127.0.0.1/tcp/4002/ws/p2p/12D3KooW…`) and the most it may do in the
browser: a `viewer` lists and reads scripts and tabs, an `operator` also
changes and runs them, and only an operator's events (its gossip) are taken,
since they fire scripts and reach FDC3 channels. Three switches turn off editing, running, and reading
pages from the mesh altogether. Every call from the mesh is kept in the
audit list there.

## Methods

What the browser answers on `/imux/mesh/call/0`:

| method | role | does |
|---|---|---|
| `browser.info`, `browser.methods` | viewer | the browser, its switches, its methods |
| `browser.script.list` / `get` / `versions` | viewer | scripts (`get` with `{"id"}`) |
| `browser.script.matching` | viewer | the scripts a URL runs (`{"url"}`) |
| `browser.script.put` | operator | makes or changes one: `{"script":{…},"version":N}` refuses unless it is at N |
| `browser.script.delete` | operator | `{"id"}` |
| `browser.script.run` | operator | runs an action: `{"id","params"?,"tab"?}` |
| `browser.script.test` | operator | runs code unsaved: `{"code","tab","params"?}` (editing and running both on) |
| `browser.stream.list` / `read` | viewer | what emitters kept: `{"name","since"?}` |
| `browser.tabs` | viewer | open tabs |
| `browser.open` / `focus` / `close` | operator | `{"url"}`, `{"tab"}` |
| `browser.read` / `screenshot` | operator | a tab's text, or its picture (off unless allowed) |

Events it publishes: `browser.tab.opened`, `browser.tab.closed`,
`browser.tab.navigated`, `browser.script.changed`, an emitter's `topic`, and
FDC3 channels as `fdc3.channel.1` … `fdc3.channel.8` and
`fdc3.channel.app.NAME`.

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
| `imux.on(name, fn)` | an event while the page is open |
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
