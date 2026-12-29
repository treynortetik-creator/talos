import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { setup, TYPECHECK } from './gate-push-helpers'

describe('gate.sh --push', () => {
  it('a stamp for another tree, or from another version of the gate, is not trusted: a plain push runs the gate', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    expect(r.gatePush().code).toBe(0)
    // a new commit: the stamp is for the tree before it
    r.change(r.clone, { 'apps/web/src/c.ts': 'y\n' })
    rmSync(join(r.T, 'calls.log'), { force: true })
    const plain = r.git(r.clone, 'push', '-q', 'origin', 'HEAD:main')
    expect(plain.status, plain.stderr).toBe(0)
    expect(plain.stderr).not.toContain('the gate passed on this tree')
    expect(readFileSync(join(r.T, 'calls.log'), 'utf8')).toContain(TYPECHECK)
    // the same tree, but a stamp written by another version of the gate
    r.change(r.clone, { 'apps/web/src/d.ts': 'y\n' })
    expect(r.gatePush().code).toBe(0)
    const stamp = join(r.clone, '.git', 'talos-gate.pass')
    writeFileSync(stamp, readFileSync(stamp, 'utf8').replace(/^gate=.*$/m, 'gate=0000'))
    r.ok(r.clone, 'commit', '-q', '--allow-empty', '-m', 'empty') // a new sha with the same tree as the stamp's
    r.ok(r.clone, 'reset', '-q', '--soft', 'HEAD~1')
    r.ok(r.clone, 'commit', '-q', '--allow-empty', '-m', 'again')
    const p = r.git(r.clone, 'push', '-q', 'origin', 'HEAD:main')
    expect(p.status, p.stderr).toBe(0)
    expect(p.stderr).not.toContain('the gate passed on this tree')
  })

  it('a commit made while the gate runs was not gated: nothing is pushed', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const sneak = `cd '${r.clone}' && echo sneaked > apps/web/src/ungated.ts && git add -A && git commit -qm ungated`
    const p = r.gatePush({ ON_TYPECHECK: sneak })
    expect(p.code).toBe(1)
    expect(p.err).toContain('HEAD moved while the gate ran')
    expect(r.ok(r.origin, 'log', '-1', '--format=%s', 'main')).toBe('base')
  })
})
