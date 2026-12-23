// @vitest-environment node
// What the service worker precaches, read from REAL builds: dist/sw.js carries the injected precache manifest.
// Offline start needs every route chunk, not only what index.html links; only the heavy lazy chunks stay out.
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, relative } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const WEB = join(import.meta.dirname, '..', '..')
// Written out here on purpose (not imported): this is the contract, and a change to the code's list must change it too.
// A heavy chunk is known by its name AND the module in its source map: another module can get the same chunk name.
const HEAVY: Record<string, RegExp> = {
  // features/look/engine.ts only re-exports, so its map names what it brings in
  engine: /\/node_modules\/three\//,
  pdfDocument: /\/src\/features\/threads\/pdfDocument\.ts$/,
  xterm: /\/@xterm\/xterm\/lib\/xterm\.m?js$/,
  temml: /\/temml\/dist\/temml\.m?js$/,
}
const DENIED_OTHER =
  /\.bcmap$|^brand\/mascot\/|^brand\/mascot-pleased-512\.png$|^brand\/talos\/talos-icon-maskable-512\.png$|^assets\/[a-z-]+-(?:cyrillic|greek|vietnamese)(?:-ext)?-wght-normal-[^/]+\.woff2$/

type Built = { dist: string; files: string[]; precached: Set<string> }

function walk(root: string, dir = root): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? walk(root, join(dir, d.name)) : [relative(root, join(dir, d.name))],
  )
}

/** Builds the app as `vite build` does; `output` is merged into the bundler's output options. */
async function build(output: string): Promise<Built> {
  const dist = mkdtempSync(join(tmpdir(), 'talos-web-dist-'))
  made.push(dist)
  const script = `import { build } from 'vite'
await build({ logLevel: 'error', build: { outDir: process.argv[1], emptyOutDir: true, rolldownOptions: { output: ${output} } } })`
  await promisify(execFile)(
    'nice',
    ['-n', '15', process.execPath, '--input-type=module', '-e', script, dist],
    // a build that hangs fails here, with its output, instead of holding the test run
    { cwd: WEB, env: { ...process.env, NODE_ENV: 'production' }, timeout: 300_000, killSignal: 'SIGKILL' },
  )
  // injectManifest writes the entries as double-quoted JSON strings or {url:"..."}; the worker's own code uses backticks.
  const sw = readFileSync(join(dist, 'sw.js'), 'utf8')
  const precached = new Set(
    [...sw.matchAll(/"([\w@./-]+\.(?:js|css|html|png|svg|ico|woff2|webmanifest))"/g)].map((m) => m[1] as string),
  )
  return { dist, files: walk(dist), precached }
}

const sourcesOf = (b: Built, file: string): string[] =>
  existsSync(join(b.dist, `${file}.map`))
    ? (JSON.parse(readFileSync(join(b.dist, `${file}.map`), 'utf8')) as { sources: string[] }).sources
    : []

const isHeavy = (b: Built, file: string): boolean =>
  /^assets\/xterm-[^/]+\.css$/.test(file) ||
  Object.entries(HEAVY).some(
    ([name, module]) =>
      file.startsWith(`assets/${name}-`) && file.endsWith('.js') && sourcesOf(b, file).some((s) => module.test(s)),
  )

/** The files a built script or page cannot load without: static imports and re-exports, and what index.html links. */
function needs(b: Built, file: string): string[] {
  const text = readFileSync(join(b.dist, file), 'utf8')
  if (file.endsWith('.html'))
    return [...text.matchAll(/(?:src|href)="\/(assets\/[^"]+\.(?:js|css))"/g)].map((m) => m[1] as string)
  return [...text.matchAll(/(?:\bfrom|\bimport)\s*["'`](\.{1,2}\/[\w@./-]+\.js)["'`]/g)].map((m) =>
    posix.join(posix.dirname(file), m[1] as string),
  )
}

/** "a needs b" for every precached page or script a whose static import (or link) b is not precached. */
const brokenOffline = (b: Built): string[] =>
  [...b.precached]
    .filter((f) => /\.(?:js|html)$/.test(f))
    .flatMap((f) =>
      needs(b, f)
        .filter((n) => !b.precached.has(n))
        .map((n) => `${f} needs ${n}`),
    )

const made: string[] = []
let app: Built
let split: Built

beforeAll(async () => {
  // `split` is the same app with the start-up module src/ui/engine.ts in a chunk of its own, as the bundler may do any day.
  ;[app, split] = await Promise.all([
    build('{}'),
    build('{ codeSplitting: { groups: [{ name: "engine", test: /src\\/ui\\/engine\\.ts$/ }] } }'),
  ])
}, 600_000)

afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true })
})

describe('service worker precache, from a real build', () => {
  it('holds the shell page and manifest', () => {
    expect(app.precached.has('index.html')).toBe(true)
    expect(app.precached.has('manifest.webmanifest')).toBe(true)
  })
  it('holds every built .js and .css that is not on the deny-list (route chunks included)', () => {
    const wanted = app.files.filter(
      (f) => /\.(?:js|css)$/.test(f) && f !== 'sw.js' && !isHeavy(app, f) && !DENIED_OTHER.test(f),
    )
    expect(wanted.length).toBeGreaterThan(50)
    expect(wanted.filter((f) => !app.precached.has(f))).toEqual([])
    // the chunks the app needs to start, by name
    for (const name of ['home', 'ThreadList', 'WelcomeScreen', 'inbox', 'CardView', 'share', 'SettingsScreen'])
      expect(
        wanted.some((f) => f.startsWith(`assets/${name}-`)),
        `${name} chunk exists in the build`,
      ).toBe(true)
    // approvals and enrolling have no chunk name of their own: found by the module they are built from
    for (const module of ['/src/features/auth/EnrollPage.tsx', '/src/features/cards/PermissionCard.tsx'])
      expect(
        wanted.some((f) => sourcesOf(app, f).some((s) => s.endsWith(module))),
        `${module} is in a precached chunk`,
      ).toBe(true)
  })
  it('holds everything its own pages and scripts import statically', () => {
    // the check itself sees the graph: the page links scripts, and scripts import scripts
    expect(needs(app, 'index.html').length).toBeGreaterThan(0)
    expect([...app.precached].filter((f) => f.endsWith('.js') && needs(app, f).length > 0).length).toBeGreaterThan(50)
    expect(brokenOffline(app)).toEqual([])
  })
})
