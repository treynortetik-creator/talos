// The BOARD.md Stop hook, run for real with bash: it blocks a stop once, with a plain reason, when the board was not
// rewritten this turn or is over 4 KB; it never blocks twice in a row and it fails open on anything broken.
import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const TEMPLATES = resolve(import.meta.dir, '..', '..', '..', 'kit', 'templates', 'lead')
const STOP = join(TEMPLATES, 'board-stop.sh')
const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
const lead = () => {
  const d = mkdtempSync(join(realpathSync(tmpdir()), 'tl-hook-'))
  made.push(d)
  mkdirSync(join(d, '.claude'))
  return d
}
const at = (p: string, secs: number) => utimesSync(p, secs, secs)
const run = (script: string, dir: string, stdin: string) =>
  spawnSync('bash', [script], {
    input: stdin,
    env: { PATH: process.env.PATH ?? '', CLAUDE_PROJECT_DIR: dir },
    encoding: 'utf8',
  })
const stop = (dir: string, active = false) =>
  run(STOP, dir, JSON.stringify({ stop_hook_active: active, session_id: 's' }))
const blocked = (r: { stdout: string }) => (r.stdout.trim() ? JSON.parse(r.stdout) : null)

describe('board-stop.sh', () => {
  test('a board older than the turn blocks once, with a plain reason naming the file and the 4 KB limit', () => {
    const d = lead()
    writeFileSync(join(d, 'BOARD.md'), 'old')
    writeFileSync(join(d, '.claude', '.turn-start'), '')
    at(join(d, 'BOARD.md'), 1000)
    at(join(d, '.claude', '.turn-start'), 2000)
    const r = stop(d)
    expect(r.status).toBe(0)
    const b = blocked(r)
    expect(b.decision).toBe('block')
    expect(b.reason).toContain('BOARD.md')
    expect(b.reason).toMatch(/4 KB/)
    expect(b.reason).not.toMatch(/[\r\n]{3}/)
  })

  test('the stop that follows the block is let through, even though the board is still wrong (never a loop)', () => {
    const d = lead()
    expect(blocked(stop(d))?.decision).toBe('block') // no board at all
    const again = stop(d, true)
    expect(again.status).toBe(0)
    expect(again.stdout.trim()).toBe('')
  })
})
