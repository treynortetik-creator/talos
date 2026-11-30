// One home for the "how to use Talos" rules: instructions.ts (what the MCP server tells the agent). The default preamble holds
// only what is about this thread, plus a pointer; a rule named in both is two copies that drift.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WORKER_INSTRUCTIONS } from '../../src/instructions.ts'
import { defaultPreamble, workerPreamble } from '../../src/supervisor/worker-preamble.ts'

/** Words that name a tool or a tool rule. Each is in WORKER_INSTRUCTIONS (checked below), so none may be in the preamble too. */
const TOOL_RULE_WORDS = [
  'read_inbound',
  'handoff',
  'RESULT',
  'BLOCK',
  'trust=agent',
  'schedule_propose',
  'schedules_list',
  'schedule_run_start',
  'schedule_run_done',
  'kind=schedule_run',
  'card',
  'reply',
  "don't own",
]

const sentences = (s: string) => s.split(/(?<=[.!?])\s+/).filter((x) => x.length > 20)

describe('the default preamble and the tool instructions', () => {
  it('every tool-rule word is said by instructions.ts (so the list above means something)', () => {
    for (const w of TOOL_RULE_WORDS) expect(WORKER_INSTRUCTIONS).toContain(w)
  })
  it('no tool-rule word is in the default preamble', () => {
    const t = defaultPreamble('trip')
    for (const w of TOOL_RULE_WORDS) expect(t).not.toContain(w)
  })
  it('no sentence of the default preamble is also in instructions.ts', () => {
    for (const s of sentences(defaultPreamble('trip'))) expect(WORKER_INSTRUCTIONS).not.toContain(s)
  })
  it('keeps the thread lines and points at the tool instructions', () => {
    const t = defaultPreamble('trip')
    expect(t).toContain('You are the dedicated session for the Talos thread "trip".')
    expect(t).toContain('Keep threads/trip.state.md current')
    expect(t).toContain('In the agent folder: no git commands.')
    expect(t).toContain('Talos tool instructions')
  })
})

describe('a custom WORKER.md wins over the default', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })
  it('is the whole preamble: no default line is added to it', () => {
    const d = mkdtempSync(join(tmpdir(), 'talos-preamble-'))
    dirs.push(d)
    mkdirSync(join(d, 'threads', 'trip'), { recursive: true })
    writeFileSync(join(d, 'threads', 'trip', 'WORKER.md'), 'Only plan the trip.\n')
    const out = workerPreamble(d, 'trip')
    expect(out).toBe('Only plan the trip.\n')
    expect(out).not.toContain('dedicated session')
    expect(out).not.toContain('Talos tool instructions')
  })
})
