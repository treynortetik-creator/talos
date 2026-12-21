// gate-reads: apps/relay/src/* packages/testkit/src/* apps/bridge/src/inbound.ts apps/bridge/src/hub/server.ts apps/bridge/src/relay-http.ts apps/bridge/src/transport.ts
// One list per thing (AGENTS.md rule 4): which frame types are owner-signed, durable, consumable, pairing-only and so on is
// read off the protocol's FRAME_TABLE. Hand-written subsets belong only where a consumer needs a narrower list.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { FRAME_TYPES } from '../src/index.ts'

/** The repo's root (this file is packages/protocol/test/). */
const ROOT = fileURLToPath(new URL('../../../', import.meta.url))

const FRAME_TYPE_NAMES = new Set<string>(FRAME_TYPES)
const SCANNED = [
  'apps/relay/src',
  'packages/testkit/src',
  'apps/bridge/src/inbound.ts',
  'apps/bridge/src/hub/server.ts',
  'apps/bridge/src/relay-http.ts',
  'apps/bridge/src/transport.ts',
]

// Match the declaration and its members so a new list or a change to a subset still needs review.
// The relay's READ_BUCKETS is a map of frame types to rate bucket names.
const KNOWN_SUBSETS = new Set([
  // The worker hub accepts this subset of the bridge's outbound frames.
  'apps/bridge/src/hub/server.ts HUB_OUT_TYPES: reply, card.create, card.update, status, receipt',
  // The worker hub waits for a durable acknowledgement for replies and card changes.
  'apps/bridge/src/hub/server.ts DURABLE: reply, card.create, card.update',
  // The relay's HTTP fallback accepts fewer frame types than its socket.
  'apps/bridge/src/relay-http.ts HTTP_POSTABLE: reply, card.create, thread.upsert, inbox.update',
  // These outbox rows can outlive the ordinary retention window.
  'apps/bridge/src/transport.ts KEPT_UNTIL_DELIVERED: reply, card.create, card.update',
  // The schedule router counts pending answers for schedules and heartbeat tests only.
  'apps/relay/src/core/schedules.ts ANSWERS: schedules.snapshot, schedule.detail, heartbeat.test_result',
])

function files(path: string): string[] {
  const full = join(ROOT, path)
  if (statSync(full).isFile()) return [path]
  return readdirSync(full, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.ts'))
    .map((e) => join(path, e.parentPath.slice(full.length), e.name))
}

type FrameList = { name: string; types: string[] }

/** The literal lists whose items contain two or more frame types, or any dotted frame type. */
function handKeptFrameLists(source: string): FrameList[] {
  const found: FrameList[] = []
  const file = ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true)
  const visit = (node: ts.Node): void => {
    if (ts.isArrayLiteralExpression(node)) {
      const types = node.elements.flatMap((item) =>
        ts.isStringLiteralLike(item) && FRAME_TYPE_NAMES.has(item.text) ? [item.text] : [],
      )
      if (types.length >= 2 || types.some((type) => type.includes('.'))) {
        let parent = node.parent
        while (ts.isParenthesizedExpression(parent)) parent = parent.parent
        const set = ts.isNewExpression(parent) && ts.isIdentifier(parent.expression) && parent.expression.text === 'Set'
        const tuple = ts.isAsExpression(parent) && parent.type.getText(file) === 'const'
        const includes =
          ts.isPropertyAccessExpression(parent) && parent.name.text === 'includes' && ts.isCallExpression(parent.parent)
        if (set || tuple || includes) {
          const declaration = parent.parent
          const name = ts.isVariableDeclaration(declaration) ? declaration.name.getText(file) : '<inline>'
          found.push({ name, types })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

describe('no hand-kept frame lists outside the frame table', () => {
  it('finds a Set of frame types written by hand', () => {
    expect(handKeptFrameLists("const X = new Set(['message', 'card.resolve'])")).toHaveLength(1)
    expect(handKeptFrameLists("const X = new Set<string>(['inbox.update'])")).toHaveLength(1)
    expect(handKeptFrameLists("const X = new Set(['general', 'inbox'])")).toEqual([])
    expect(handKeptFrameLists('const X = FRAME_SETS.owner')).toEqual([])
  })

  it('finds frame lists written as constant tuples or used for an includes check', () => {
    expect(handKeptFrameLists('const kinds = ["reply", "card.create"] as const')).toHaveLength(1)
    expect(handKeptFrameLists("const matches = ['reply', 'card.create'].includes(frame.type)")).toHaveLength(1)
    expect(handKeptFrameLists("const matches = (['card.update'] as const).includes(frame.type)")).toHaveLength(1)
    expect(handKeptFrameLists("// ['reply', 'card.create'].includes(frame.type)")).toEqual([])
    expect(handKeptFrameLists("const phases = ['ready', 'waiting'] as const")).toEqual([])
  })

  it('the relay, test relay and bridge use the frame table or a documented subset', () => {
    const bad: string[] = []
    const all = SCANNED.flatMap(files)
    expect(all.length).toBeGreaterThan(50) // the scan reads the real tree, not nothing
    expect(all).toContain('apps/bridge/src/inbound.ts')
    for (const path of all) {
      for (const hit of handKeptFrameLists(readFileSync(join(ROOT, path), 'utf8'))) {
        const description = `${path} ${hit.name}: ${hit.types.join(', ')}`
        if (!KNOWN_SUBSETS.has(description)) bad.push(description)
      }
    }
    expect(bad).toEqual([])
  })
})
