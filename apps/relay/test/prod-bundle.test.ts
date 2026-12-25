// gate-reads: apps/relay/package.json
// What the relay ships. Bundles the relay entry in memory with the production build's own settings (apps/relay/scripts/build.mjs)
// and checks the result: nothing test-only is in it, and every package it imports at run time is a declared dependency of the
// relay. Ports "no test hook or fake client in the shipped bundles" and "every package the relay bundle imports ..." from the
// old browser-lane spec 10-production-bundle (the boot-in-production and bad-environment cases are in env.test.ts and
// auth/anonymous-surface.test.ts). The web bundle is not scanned here: building it takes minutes.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { t } from '@talos-app/testkit'
import { build } from 'esbuild'
import { describe, expect, it } from 'vitest'

const RELAY = join(dirname(fileURLToPath(import.meta.url)), '..')

let made: Promise<string> | undefined
/** Built once for the file. */
const bundle = () => (made ??= makeBundle())
async function makeBundle(): Promise<string> {
  const out = await build({
    entryPoints: [join(RELAY, 'src/index.ts')],
    write: false,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    outfile: join(RELAY, 'dist-scan/index.js'), // never written; esbuild wants a name
    define: { __TALOS_VERSION__: JSON.stringify('0.0.0-scan') },
    logLevel: 'silent',
    plugins: [
      {
        name: 'externalize-npm-deps',
        setup(b) {
          b.onResolve({ filter: /^[^./]/ }, (args) =>
            args.path.startsWith('@talos-app/') ? undefined : { path: args.path, external: true },
          )
        },
      },
    ],
  })
  return out.outputFiles.map((f) => f.text).join('\n')
}

describe('the relay bundle that ships', () => {
  it(
    'holds no test hook and no fake client',
    async () => {
      const text = await bundle()
      expect(text.length).toBeGreaterThan(100_000) // a real bundle, not an empty one
      const forbidden = [
        /X-Test-Session/i,
        /X-Test-Bridge/i,
        /X-Test-Stepup/i,
        /createTestAuth/,
        /installTestAuth/,
        /createFakeClient/,
        /FakeRelay/,
        /FakeClaude/,
        /\/__test/,
      ]
      for (const re of forbidden) expect(re.test(text), `the relay bundle contains ${re}`).toBe(false)
    },
    t(60_000),
  )

  it(
    'imports only packages the relay declares as dependencies',
    async () => {
      const text = await bundle()
      const imported = new Set<string>()
      for (const m of text.matchAll(/(?:from\s*|import\s*\(\s*)"([^"./][^"]*)"/g)) {
        const spec = m[1] as string
        if (spec.startsWith('node:') || !/^(@[a-z0-9~-][\w.~-]*\/)?[a-z0-9~-][\w.~-]*(\/.*)?$/.test(spec)) continue
        imported.add(spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : (spec.split('/')[0] as string))
      }
      const pkg = JSON.parse(readFileSync(join(RELAY, 'package.json'), 'utf8')) as {
        dependencies: Record<string, string>
      }
      expect([...imported].filter((n) => !(n in pkg.dependencies))).toEqual([])
      expect(imported.size).toBeGreaterThan(8)
    },
    t(60_000),
  )
})
