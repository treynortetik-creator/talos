import { describe, expect, it } from 'bun:test'
import { matchTool, normaliseAnnotations, runsWithoutTap } from '../../src/apps/catalog.ts'
import { checkHtml } from '../../src/apps/html-check.ts'

describe('normaliseAnnotations (M6.3 cases)', () => {
  it('read-only and destructive together is destructive (a card)', () => {
    const t = normaliseAnnotations({ readOnly: true, destructive: true })
    expect(t.destructive).toBe(true)
    expect(runsWithoutTap(t)).toBe(false)
  })
  it('an unknown value fails safe: strings and numbers are not booleans', () => {
    expect(normaliseAnnotations({ readOnly: 'true', destructive: 0, openWorld: 'no' })).toEqual({
      read_only: false,
      destructive: true,
      open_world: true,
    })
    expect(normaliseAnnotations(null)).toEqual({ read_only: false, destructive: true, open_world: true })
    expect(normaliseAnnotations([true])).toEqual({ read_only: false, destructive: true, open_world: true })
  })
})

describe('tool names and matching', () => {
  it('matchTool prefers the exact name, then the longest __ suffix, and rejects another prefix', () => {
    const server = {
      server: 'a',
      source: 'local',
      tool_prefix: 'mcp__a__',
      tools: [
        { name: 'x', visibility: ['model', 'app'], read_only: false, destructive: true, open_world: true },
        { name: 'get__x', visibility: ['model', 'app'], read_only: false, destructive: true, open_world: true },
      ],
      resources: [],
    } as never
    expect(matchTool(server, 'mcp__a__x')?.name).toBe('x')
    expect(matchTool(server, 'mcp__a__get__x')?.name).toBe('get__x')
    expect(matchTool(server, 'mcp__b__x')).toBeUndefined()
    expect(matchTool(server, 'mcp__a__y')).toBeUndefined()
  })
})

const CSP = { resource_domains: ['https://cdn.example.com', 'https://*.static.example.com'] }
const SRI256 = `sha256-${'A'.repeat(43)}=`

describe('static HTML check (M5.1)', () => {
  it('a "javascript:" inside script text is fine; as a URL attribute it is refused, however it is spelled', async () => {
    expect((await checkHtml('<script>if (u.startsWith("javascript:")) bad()</script>', CSP)).ok).toBe(true)
    for (const attr of ['href', 'src', 'action', 'formaction', 'xlink:href']) {
      const r = await checkHtml(`<a ${attr}="javascript:alert(1)">x</a>`, CSP)
      expect(r.ok).toBe(false)
    }
    expect((await checkHtml('<a href=" \tJaVa\nScRiPt:alert(1)">x</a>', CSP)).ok).toBe(false)
    expect((await checkHtml('<a href="https://x.example.com/javascript:ok">x</a>', CSP)).ok).toBe(true)
  })
  it('inline event handlers are refused', async () => {
    for (const h of ['onclick', 'onerror', 'onload', 'ONFOCUS'])
      expect((await checkHtml(`<img ${h}="x()">`, CSP)).ok).toBe(false)
    expect((await checkHtml('<div data-online="1" title="on">x</div>', CSP)).ok).toBe(true)
  })
  it('remote scripts and styles need integrity, crossorigin, a declared host and an exact file URL', async () => {
    const s = (attrs: string) => checkHtml(`<script ${attrs}></script>`, CSP)
    const bad1 = await s('src="https://cdn.example.com/a.js"')
    expect(!bad1.ok && bad1.reason).toContain(
      'Code not pinned: loads https://cdn.example.com/a.js without an integrity hash',
    )
    expect((await s(`src="https://cdn.example.com/a.js" integrity="${SRI256}"`)).ok).toBe(false) // no crossorigin
    expect((await s(`src="https://other.example.com/a.js" integrity="${SRI256}" crossorigin`)).ok).toBe(false) // host not declared
    expect((await s(`src="http://cdn.example.com/a.js" integrity="${SRI256}" crossorigin`)).ok).toBe(false)
    expect((await s(`src="//cdn.example.com/a.js" integrity="${SRI256}" crossorigin`)).ok).toBe(false)
    expect((await s(`src="a.js" integrity="${SRI256}" crossorigin`)).ok).toBe(false)
    expect((await s(`src="https://cdn.example.com/a.js?v=2" integrity="${SRI256}" crossorigin`)).ok).toBe(false) // query
    expect((await s('src="https://cdn.example.com/a.js" integrity="md5-xx" crossorigin')).ok).toBe(false)
    const ok = await checkHtml(
      `<script src="https://cdn.example.com/a.js" integrity="${SRI256}" crossorigin="anonymous"></script><link rel="stylesheet" href="https://x.static.example.com/s.css" integrity="${SRI256}" crossorigin><link rel="modulepreload" href="https://cdn.example.com/m.js" integrity="${SRI256}" crossorigin>`,
      CSP,
    )
    expect(ok).toEqual({
      ok: true,
      script_hashes: [],
      script_urls: ['https://cdn.example.com/a.js', 'https://cdn.example.com/m.js'],
      style_urls: ['https://x.static.example.com/s.css'],
    })
    // a stylesheet link with no integrity is refused just like a script
    expect((await checkHtml('<link rel="stylesheet" href="https://cdn.example.com/s.css">', CSP)).ok).toBe(false)
  })
})
