// Builds dist/firefox and dist/chrome from one source tree; with --zip, the
// archives the stores take (and the source archive addons.mozilla.org asks
// for, the code being bundled); with --watch, rebuilds on change.

import * as esbuild from 'esbuild'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'

const args = new Set(process.argv.slice(2))
const pkg = JSON.parse(await readFile('package.json', 'utf8'))
const targets = ['firefox', 'chrome']
const production = !args.has('--watch')

const entries = [
  // The background and the extension's pages: modules.
  { in: 'src/background/index.ts', out: 'background', format: 'esm' },
  { in: 'src/ui/editor.tsx', out: 'editor', format: 'esm' },
  { in: 'src/ui/popup.tsx', out: 'popup', format: 'esm' },
  { in: 'src/ui/options.tsx', out: 'options', format: 'esm' },
  { in: 'src/ui/terminal.tsx', out: 'terminal', format: 'esm' },
  // Put in pages: classic scripts.
  { in: 'src/runtime/runtime.ts', out: 'runtime', format: 'iife' },
  { in: 'src/fdc3/relay.ts', out: 'fdc3-relay', format: 'iife' },
  { in: 'src/fdc3/page.ts', out: 'fdc3-page', format: 'iife' },
]

// A browser's manifest over the base: objects merged, permission lists
// joined (a browser's adds to the base's, never drops one), other values its own.
const JOINED = new Set(['permissions', 'optional_permissions', 'host_permissions', 'optional_host_permissions'])

function merge(base, extra) {
  const out = { ...base }
  for (const [key, value] of Object.entries(extra)) {
    if (JOINED.has(key) && Array.isArray(value)) out[key] = [...new Set([...(base[key] ?? []), ...value])]
    else out[key] = value && typeof value === 'object' && !Array.isArray(value) && base[key] ? merge(base[key], value) : value
  }
  return out
}

async function manifest(target) {
  const base = JSON.parse(await readFile('manifest/base.json', 'utf8'))
  const extra = JSON.parse(await readFile(`manifest/${target}.json`, 'utf8'))
  return { ...merge(base, extra), version: pkg.version }
}

async function contexts(target) {
  const dir = `dist/${target}`
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  await cp('static', dir, { recursive: true })
  await cp('LICENSE', `${dir}/LICENSE`)
  await writeFile(`${dir}/manifest.json`, JSON.stringify(await manifest(target), null, 2) + '\n')
  return Promise.all(
    ['esm', 'iife'].map((format) =>
      esbuild.context({
        entryPoints: entries.filter((e) => e.format === format).map((e) => ({ in: e.in, out: e.out })),
        outdir: dir,
        bundle: true,
        format,
        // Chrome 138 and Firefox 140: the oldest each manifest allows.
        target: ['chrome138', 'firefox140'],
        platform: 'browser',
        // Readable, so a store's reviewers can read it; still small.
        minify: false,
        sourcemap: production ? false : 'inline',
        legalComments: 'linked',
        define: { 'process.env.NODE_ENV': production ? '"production"' : '"development"' },
        jsx: 'automatic',
        logLevel: 'warning',
      }),
    ),
  )
}

const all = (await Promise.all(targets.map(contexts))).flat()
if (args.has('--watch')) {
  await Promise.all(all.map((c) => c.watch()))
  console.log('watching: dist/firefox, dist/chrome')
} else {
  await Promise.all(all.map((c) => c.rebuild()))
  await Promise.all(all.map((c) => c.dispose()))
  console.log(`built ${pkg.version}: dist/firefox, dist/chrome`)
}

if (args.has('--zip')) {
  const name = `imux-ext-${pkg.version}`
  await mkdir('dist/packages', { recursive: true })
  for (const target of targets) {
    const file = `dist/packages/${name}-${target}.zip`
    await rm(file, { force: true })
    execFileSync('zip', ['-qrX', `../packages/${name}-${target}.zip`, '.'], { cwd: `dist/${target}`, stdio: 'inherit' })
    console.log(file)
  }
  // The source addons.mozilla.org asks for with a bundled add-on: what git tracks.
  const source = `dist/packages/${name}-source.zip`
  await rm(source, { force: true })
  execFileSync('git', ['archive', '--format=zip', `--prefix=${name}/`, '-o', source, 'HEAD'], { stdio: 'inherit' })
  console.log(source)
}
