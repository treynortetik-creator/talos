// configHolds: the read-back a restart uses to tell an applied card from one never written. A created thread is judged on the
// fields its creation line set, in the form the writer stores them; defaults the schema fills in, and fields a later line of the
// same card sets, are not the creation line's to judge.
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import {
  AgentConfig,
  type AgentConfigT,
  agentConfigPatch,
  configHolds,
  MAX_CONFIG_LINES,
  resolveConfigChanges,
} from '../src/index.ts'

const thread = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  kind: 'agent',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2001-03-04T00:00:00.000Z',
  ...extra,
})
const base: AgentConfigT = AgentConfig.parse({
  ...defaultConfig,
  dedicated: { enabled: true },
  threads: [...defaultConfig.threads, thread('garden')],
})

/** Resolve the card, write it as the apply does, and read every line back from the written config. */
function writtenAndReadBack(raw: Array<{ path: string; value: unknown }>, edit?: (c: AgentConfigT) => AgentConfigT) {
  const r = resolveConfigChanges(raw, base, { roots: { agent: '/a', allowed: ['/a'] } as never })
  if (!r.ok) throw new Error(r.error)
  const patch = agentConfigPatch(r.changes, base, '2001-03-05T00:00:00.000Z')
  let after = AgentConfig.parse({ ...base, ...patch })
  if (edit) after = edit(after)
  const paths = r.changes.map((c) => c.path)
  return r.changes.map((c) => configHolds(after, c.path, c.new, paths))
}

describe('a created thread whose card was applied reads back as holding', () => {
  it('A: made with a model, its idle minutes set by a later line', () => {
    const held = writtenAndReadBack([
      { path: 'threads.fl', value: { name: 'Fl', session: 'dedicated', model: 'opus' } },
      { path: 'threads.fl.idle_park_min', value: 45 },
    ])
    expect(held).toEqual([true, true])
  })
  it('C: made with idle minutes, its model set by a later line', () => {
    const held = writtenAndReadBack([
      { path: 'threads.fl', value: { name: 'Fl', session: 'dedicated', idle_park_min: 45 } },
      { path: 'threads.fl.model', value: 'opus' },
    ])
    expect(held).toEqual([true, true])
  })
  it('D: made mint, recoloured pink by a later line', () => {
    const held = writtenAndReadBack([
      { path: 'threads.fl', value: { name: 'Fl', color: 'mint' } },
      { path: 'threads.fl.color', value: 'pink' },
    ])
    expect(held).toEqual([true, true])
  })
  it('F: made dedicated under a parent, switched to shared by a later line', () => {
    const held = writtenAndReadBack([
      { path: 'threads.fl', value: { name: 'Fl', parent: 'garden', session: 'dedicated' } },
      { path: 'threads.fl.session', value: 'shared' },
    ])
    expect(held).toEqual([true, true])
  })
  it('made with a model alone: the defaults the schema adds are not judged', () => {
    expect(
      writtenAndReadBack([{ path: 'threads.fl', value: { name: 'Fl', session: 'dedicated', model: 'opus' } }]),
    ).toEqual([true])
  })
})

describe('a created thread that does not hold what its card set is still not read as applied', () => {
  const recolour = (to: string) => (c: AgentConfigT) => ({
    ...c,
    threads: c.threads.map((t) => (t.id === 'fl' ? { ...t, color: to } : t)),
  })
  it('a colour the card set, changed since', () => {
    expect(
      writtenAndReadBack([{ path: 'threads.fl', value: { name: 'Fl', color: 'mint' } }], recolour('pink')),
    ).toEqual([false])
  })
  it('a model the card set, changed since, with another field set by a later line', () => {
    const otherModel = (c: AgentConfigT) => ({
      ...c,
      threads: c.threads.map((t) =>
        t.id === 'fl' ? { ...t, session_opts: { ...(t.session_opts ?? {}), model: 'haiku' } } : t,
      ),
    })
    const held = writtenAndReadBack(
      [
        { path: 'threads.fl', value: { name: 'Fl', session: 'dedicated', model: 'opus' } },
        { path: 'threads.fl.idle_park_min', value: 45 },
      ],
      otherModel as never,
    )
    expect(held).toEqual([false, true])
  })
  it('the later line itself, changed since, does not hold', () => {
    const held = writtenAndReadBack(
      [
        { path: 'threads.fl', value: { name: 'Fl', color: 'mint' } },
        { path: 'threads.fl.color', value: 'pink' },
      ],
      recolour('mint'),
    )
    expect(held).toEqual([true, false])
  })
})

describe('a proposal over the line limit says the line limit', () => {
  it(`${MAX_CONFIG_LINES + 1} lines are refused in words that name ${MAX_CONFIG_LINES} lines, not the 6 changes`, () => {
    const raw = Array.from({ length: MAX_CONFIG_LINES + 1 }, (_, i) => ({ path: `threads.t${i}.name`, value: 'x' }))
    const r = resolveConfigChanges(raw, base)
    expect(r.ok).toBe(false)
    const error = r.ok ? '' : r.error
    expect(error).toContain(`At most ${MAX_CONFIG_LINES} lines in one proposal`)
    expect(error).not.toMatch(/At most 6/)
  })
})
