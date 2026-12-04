// The package's entry (src/index.ts) is what the web app and the browser specs bundle: it must build for a browser, so no
// module it reaches may import node:* (release-manifest.ts is Node-only and is imported by its own path). This runs in the
// fast gate; the browser specs (test-browser/) only run in CI's browser job, where a641326 first showed the break.
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { expect, it } from 'vitest'

it('src/index.ts bundles for the browser', async () => {
  const out = await build({
    entryPoints: [fileURLToPath(new URL('../src/index.ts', import.meta.url))],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    logLevel: 'silent',
  }).catch((e: { errors?: { text: string }[] }) => ({ errors: e.errors ?? [{ text: String(e) }] }))
  expect(out.errors.map((e) => e.text)).toEqual([])
}, 30_000)

// esbuild escapes non-ASCII in strings but leaves it raw in regex literals. A page that serves the bundle without a charset
// (test-browser/owner-sig.spec.ts did) decodes it as Latin-1, and a raw character class such as invite.ts's quote set came
// out as a backwards range: the whole bundle failed to parse (CI browser job at ef5b732). Write such characters as \u escapes.
it('the minified browser bundle is plain ASCII, so it parses whatever charset it is served with', async () => {
  const out = await build({
    entryPoints: [fileURLToPath(new URL('../src/index.ts', import.meta.url))],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    minifyWhitespace: true,
    logLevel: 'silent',
  })
  const text = out.outputFiles[0]?.text ?? ''
  expect([...text.matchAll(/.{0,40}[\u0080-\uffff]+.{0,20}/g)].map((m) => m[0])).toEqual([])
})
