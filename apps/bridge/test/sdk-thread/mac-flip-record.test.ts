// The record the Mac's "Open terminal" writes (apps/desktop SdkTerminalFlip) is the one TerminalFlip reads: same file, same words, same
// return time (the vectors in apps/desktop/Tests/Fixtures/sdk-handoff/flip.json, which the Swift tests read too).
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FLIP_FILE, TERMINAL_RETURN_MS, TerminalFlip } from '../../src/sdk-thread/terminal-flip.ts'

const fx = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../../../desktop/Tests/Fixtures/sdk-handoff/flip.json'),
    'utf8',
  ),
) as { returnMs: number; file: string; record: Record<string, string> }
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('the Mac writes the flip record the bridge reads', () => {
  it('has the same file name and return time', () => {
    expect(FLIP_FILE).toBe(fx.file)
    expect(TERMINAL_RETURN_MS).toBe(fx.returnMs)
  })

  const rig = (runtime: 'sdk' | 'cli', now: number, deadline: number) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-handoff-')))
    dirs.push(home)
    writeFileSync(join(home, FLIP_FILE), JSON.stringify({ trip: { deadline, ...fx.record } }))
    const sets: string[] = []
    let rt: 'sdk' | 'cli' = runtime
    const flip = new TerminalFlip({
      home,
      clock: { now: () => now },
      runtime: () => rt,
      setRuntime: (_t, to) => {
        sets.push(to)
        rt = to
        return true
      },
      audit: () => {},
    })
    return { flip, sets, home }
  }

  it('a record the Mac wrote is kept while the thread is on the cli and before its deadline', () => {
    const x = rig('cli', 1000, 1000 + TERMINAL_RETURN_MS)
    x.flip.tick()
    expect(x.sets).toEqual([])
    expect(readFileSync(join(x.home, FLIP_FILE), 'utf8')).toContain('trip')
  })

  it('past its deadline the bridge gives the thread back to the sdk, and the record goes', () => {
    const x = rig('cli', 5_000_000, 1000 + TERMINAL_RETURN_MS)
    x.flip.tick()
    expect(x.sets).toEqual(['sdk'])
    expect(() => readFileSync(join(x.home, FLIP_FILE), 'utf8')).toThrow()
  })

  it('a record with the config still on sdk is dropped, never acted on (a flip that never reached the config)', () => {
    const x = rig('sdk', 1000, 1000 + TERMINAL_RETURN_MS)
    x.flip.tick()
    expect(x.sets).toEqual([])
    expect(() => readFileSync(join(x.home, FLIP_FILE), 'utf8')).toThrow()
  })
})
