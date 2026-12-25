// @vitest-environment node
// gate-reads: apps/web/src/*
// The rule that keeps third-party pages in an opaque origin, enforced on the source: one component builds iframes,
// its attributes are fixed, and nothing in the app names a sandbox token that would widen them.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC = resolve(import.meta.dirname, '../../src')
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(n) ? [p] : []
  })
// paths with `/` whatever the OS, as the expectations below spell them
const all = files(SRC).map((p) => ({ path: relative(SRC, p).split(sep).join('/'), text: readFileSync(p, 'utf8') }))
const code = (t: string) => t.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')

describe('sandbox lint', () => {
  it('no source file names a sandbox token that widens allow-scripts', () => {
    const bad =
      /allow-(same-origin|popups|forms|modals|downloads|top-navigation|presentation|pointer-lock|orientation-lock|storage-access)/
    expect(all.filter((f) => bad.test(code(f.text))).map((f) => f.path)).toEqual([])
  })

  it('only ui/SandboxedFrame.tsx creates an iframe, and none uses srcdoc', () => {
    const makers = all.filter((f) => /<iframe|createElement\(\s*['"]iframe/.test(code(f.text))).map((f) => f.path)
    expect(makers).toEqual(['ui/SandboxedFrame.tsx'])
    expect(all.filter((f) => /srcDoc|srcdoc/i.test(code(f.text))).map((f) => f.path)).toEqual([])
  })

  it('the host never reaches the frame by any route but postMessage to its window', () => {
    for (const f of all.filter((x) => x.path.startsWith('features/apps/'))) {
      const t = code(f.text)
      expect(t, f.path).not.toMatch(
        /contentDocument|\.contentWindow\.(document|location|eval)|srcdoc|\.innerHTML|dangerouslySetInnerHTML/,
      )
    }
  })
})
