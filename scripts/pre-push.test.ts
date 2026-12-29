// The pre-push hook and the gate it hands over to (scripts/gate.sh), for real: a real `git push` to a bare origin through the real hook, gate and
// installer. What matters is that `pnpm install` turns it on for every worktree, and that a failing check really stops the push.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { setup } from './pre-push-helpers.ts'

describe.concurrent('pre-push hook', () => {
  it('a failing check or touched suite stops the push too', async () => {
    const r = setup()
    r.install()
    r.change({ 'apps/web/src/b.ts': 'y\n' })
    r.stub(join(r.T, 'bin', 'pnpm'), 'echo "pnpm $*" >> "$CALLS"; case "$*" in *ci-no-retries*) exit 1 ;; esac; exit 0')
    const check = await r.push()
    expect(check.code).not.toBe(0)
    expect(check.err).toContain('gate: REFUSED: retries failed')
    r.stub(join(r.T, 'bin', 'pnpm'), 'echo "pnpm $*" >> "$CALLS"; case "$*" in *related*) exit 1 ;; esac; exit 0')
    const suite = await r.push()
    expect(suite.code).not.toBe(0)
    expect(suite.err).toContain('gate: REFUSED: tests (vitest related) failed')
  })

  it("files on disk that aren't what is being pushed refuse the push", async () => {
    const r = setup()
    r.install()
    r.change({ 'apps/web/src/b.ts': 'committed\n' })
    writeFileSync(join(r.clone, 'apps/web/src/b.ts'), 'edited, not committed\n')
    const p = await r.push()
    expect(p.code).not.toBe(0)
    expect(p.err).toContain("REFUSED: the files on disk aren't what you are pushing")
    expect(r.calls()).toEqual([])
  })
})
