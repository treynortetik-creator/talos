// The preamble a thread session starts with, against the Mac's (WorkerSupport.swift): the default text word for word, read
// from the Swift source itself, and WORKER.md by the Mac's reading rules.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultPreamble, workerPreamble } from '../../src/supervisor/worker-preamble.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const agent = (worker?: string | Uint8Array) => {
  const d = mkdtempSync(join(tmpdir(), 'talos-preamble-'))
  dirs.push(d)
  mkdirSync(join(d, 'threads', 'trip'), { recursive: true })
  if (worker !== undefined) writeFileSync(join(d, 'threads', 'trip', 'WORKER.md'), worker)
  return d
}

/** The Swift multi-line literal in `func preamble`, as Swift reads it: indentation stripped, `\` line ends joined. */
function swiftDefault(id: string): string {
  const src = readFileSync(
    join(import.meta.dir, '../../../desktop/Sources/TalosSupervisor/WorkerSupport.swift'),
    'utf8',
  )
  const fn = src.slice(src.indexOf('func preamble('))
  const body = fn.slice(fn.indexOf('return """\n') + 'return """\n'.length)
  const lines = body.slice(0, body.indexOf('"""')).split('\n')
  const indent = (lines.at(-1) ?? '').length // the closing delimiter's indentation
  const text = lines
    .slice(0, -1)
    .map((l) => l.slice(indent))
    .join('\n')
    .replace(/\\\n/g, '')
  return text.replaceAll('\\(id)', id)
}

describe('the preamble', () => {
  it('for a worker outside the agent folder it names the absolute state file; a WORKER.md is left as written', () => {
    const d = agent()
    const file = join(d, 'threads', 'trip.state.md')
    const t = workerPreamble(d, 'trip', join(d, 'elsewhere'))
    expect(t).toContain(`Keep ${file} current the same turn`)
    expect(t).not.toContain('Keep threads/trip.state.md')
    expect(t).toBe(defaultPreamble('trip', file))
    // inside the agent folder the relative path is right, and the Mac's text stays word for word
    expect(workerPreamble(d, 'trip', null)).toBe(swiftDefault('trip'))
    expect(workerPreamble(d, 'trip')).toBe(swiftDefault('trip'))
    expect(workerPreamble(agent('Work on the trip.\n'), 'trip', '/x')).toBe('Work on the trip.\n')
  })
  it('names the thread’s live state file, not the old thread file', () => {
    const t = defaultPreamble('trip')
    expect(t).toContain(
      'Keep threads/trip.state.md current the same turn an owner ask, a decision, a landing or a hold changes (under 8,000 characters; history goes elsewhere), and read it first after a restart or compaction.',
    )
    expect(t).not.toContain('threads/trip.md')
    expect(swiftDefault('trip')).toContain('threads/trip.state.md current')
  })
  it('the thread’s WORKER.md as written, newlines and all', () => {
    expect(workerPreamble(agent('Work on the trip.\nBe brief.\n'), 'trip')).toBe('Work on the trip.\nBe brief.\n')
  })
})
