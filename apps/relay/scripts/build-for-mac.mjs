// The Talos server in Contents/Resources/server: node apps/relay/scripts/build-for-mac.mjs <empty folder> [universal|arm64]
//   dist/index.js   the relay and every package it needs, in one file
//   node_modules/   only the database module, for each chip the bundled bun runs on
//   migrations/ web/   beside it, where the relay looks for them
//   build           the version, one line: `talos-app own-server` starts the server again when it changes
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { buildVersion } from '../../../scripts/version.mjs'

const out = process.argv[2] && resolve(process.argv[2])
if (!out || (existsSync(out) && readdirSync(out).length)) {
  console.error('build-for-mac: name a folder that is empty or not there yet')
  process.exit(64)
}
const relay = fileURLToPath(new URL('..', import.meta.url))
const web = join(relay, '../web')
const version = buildVersion()
const { version: release } = JSON.parse(readFileSync(join(relay, '../../package.json'), 'utf8'))
mkdirSync(out, { recursive: true })

await build({
  absWorkingDir: relay,
  entryPoints: { index: 'src/index.ts' },
  outdir: join(out, 'dist'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  external: ['better-sqlite3'],
  define: { __TALOS_VERSION__: JSON.stringify(version), 'process.env.TALOS_RELEASE': JSON.stringify(release) },
  // packages in the old module format ask for node's own modules with require()
  banner: {
    js: "import { createRequire as talosRequire } from 'node:module'; const require = talosRequire(import.meta.url);",
  },
})
cpSync(join(relay, 'migrations'), join(out, 'migrations'), { recursive: true })
const db = join(out, 'node_modules/better-sqlite3')
const files = ['package.json', 'LICENSE', 'lib', 'prebuilds/darwin-arm64.node']
if (process.argv[3] !== 'arm64') files.push('prebuilds/darwin-x64.node')
for (const f of files)
  cpSync(join(relay, 'node_modules/better-sqlite3', f), join(db, f), { recursive: true, dereference: true })

execFileSync(process.execPath, [join(web, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', join(out, 'web')], {
  cwd: web,
  env: { ...process.env, NODE_ENV: 'production', APP_VERSION: version, VITE_APP_VERSION: version },
  stdio: ['ignore', 'ignore', 'inherit'],
})
// Only the Mac window plays the mascot clips. Keep its movies and stills. The two large originals are for drawing icons.
for (const f of readdirSync(join(out, 'web'), { recursive: true })) {
  if (
    f.endsWith('.map') ||
    /^brand\/mascot\/talos-[^/]+\.webm$/.test(f) ||
    f === 'brand/mascot-pleased-512.png' ||
    f === 'brand/talos/talos-icon-1024.png'
  )
    rmSync(join(out, 'web', f))
}
writeFileSync(join(out, 'build'), `${version}\n`)
