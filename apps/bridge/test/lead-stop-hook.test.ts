// The BOARD.md Stop hook, run for real with bash: it blocks a stop once, with a plain reason, when the board was not
// rewritten this turn or is over 4 KB; it never blocks twice in a row and it fails open on anything broken.
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { testTempDir } from './temp-dirs.ts'

const TEMPLATES = resolve(import.meta.dir, '..', '..', '..', 'kit', 'templates', 'lead')
const STOP = join(TEMPLATES, 'board-stop.sh')
const lead = () => {
  const d = realpathSync(testTempDir('tl-hook-'))
  mkdirSync(join(d, '.claude'))
  return d
}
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
  test('the stop that follows the block is let through, even though the board is still wrong (never a loop)', () => {
    const d = lead()
    expect(blocked(stop(d))?.decision).toBe('block') // no board at all
    const again = stop(d, true)
    expect(again.status).toBe(0)
    expect(again.stdout.trim()).toBe('')
  })
})
