// One list per thing (AGENTS.md rule 4): which frame types are owner-signed, durable, consumable, pairing-only and so on is
// read off the protocol's FRAME_TABLE. The relay, the test relay and the bridge's inbound path keep no hand-written Set of
// frame types of their own: such a list is the way the fake relay once drifted from the real one.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { FRAME_TYPES } from '../src/index.ts'

/** The repo's root (this file is packages/protocol/test/). */
const ROOT = fileURLToPath(new URL('../../../', import.meta.url))

const FRAME_TYPE_NAMES = new Set<string>(FRAME_TYPES)
const SCANNED = ['apps/relay/src', 'packages/testkit/src', 'apps/bridge/src/inbound.ts']

function files(path: string): string[] {
  const full = join(ROOT, path)
  if (statSync(full).isFile()) return [path]
  return readdirSync(full, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.ts'))
    .map((e) => join(path, e.parentPath.slice(full.length), e.name))
}

/** The `new Set([...])` literals in a source text whose items are two or more frame types, or any dotted frame type. */
function handKeptFrameSets(source: string): string[] {
  const found: string[] = []
  for (const m of source.matchAll(/new Set(?:<[^>]*>)?\(\s*\[([^\]]*)\]/g)) {
    const names = [...(m[1] ?? '').matchAll(/'([a-z_][a-z0-9_.]*)'/g)].map((x) => x[1] as string)
    const types = names.filter((n) => FRAME_TYPE_NAMES.has(n))
    if (types.length >= 2 || types.some((t) => t.includes('.'))) found.push(m[0].replace(/\s+/g, ' ').slice(0, 90))
  }
  return found
}

describe('no hand-kept frame lists outside the frame table', () => {
  it('finds a Set of frame types written by hand', () => {
    expect(handKeptFrameSets("const X = new Set(['message', 'card.resolve'])")).toHaveLength(1)
    expect(handKeptFrameSets("const X = new Set<string>(['inbox.update'])")).toHaveLength(1)
    expect(handKeptFrameSets("const X = new Set(['general', 'inbox'])")).toEqual([])
    expect(handKeptFrameSets('const X = FRAME_SETS.owner')).toEqual([])
  })

  it('the relay, the test relay and the bridge inbound path read their sets off FRAME_SETS', () => {
    const bad: string[] = []
    const all = SCANNED.flatMap(files)
    expect(all.length).toBeGreaterThan(50) // the scan reads the real tree, not nothing
    expect(all).toContain('apps/bridge/src/inbound.ts')
    for (const path of all)
      for (const hit of handKeptFrameSets(readFileSync(join(ROOT, path), 'utf8'))) bad.push(`${path}: ${hit}`)
    expect(bad).toEqual([])
  })
})
