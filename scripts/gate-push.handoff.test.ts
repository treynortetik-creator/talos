// Helpers: gate-push-helpers.ts.
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { here, repoRoot, setup, TYPECHECK } from './gate-push-helpers'

describe('handoff: a machine that cannot gate hands finished work to one that can', () => {
  /** The slow machine: a handoff branch pushed from `other` with the real hook installed there. */
  /** A private list on the handing machine: a handoff is refused without one. */
  const listed = (r: ReturnType<typeof setup>) => {
    const f = join(r.T, 'private-list.txt')
    writeFileSync(f, '# none\n')
    return { ...r.env, CHECK_EXTRA_RULES: f }
  }
  /** The landing machine's private list: --from refuses without one. */
  const landing = (r: ReturnType<typeof setup>) => ({ CHECK_EXTRA_RULES: listed(r).CHECK_EXTRA_RULES })
  const handOff = (r: ReturnType<typeof setup>, branch: string, files: Record<string, string>) => {
    for (const f of [
      'pre-push.sh',
      'check-no-personal.sh',
      'check-token-shapes.sh',
      'denylist.generic.txt',
      'install-hooks.sh',
      'gate.sh',
      'talos-machine.sh',
      'path-fold.sh',
    ]) {
      mkdirSync(join(r.other, 'scripts'), { recursive: true })
      cpSync(join(here, f), join(r.other, 'scripts', f))
    }
    cpSync(join(here, 'gate'), join(r.other, 'scripts/gate'), { recursive: true })
    cpSync(join(repoRoot, '.githooks'), join(r.other, '.githooks'), { recursive: true })
    spawnSync('bash', ['scripts/install-hooks.sh'], { cwd: r.other, env: r.env, encoding: 'utf8' })
    r.ok(r.other, 'pull', '-q')
    const env = listed(r)
    for (const [f, t] of Object.entries(files)) {
      mkdirSync(dirname(join(r.other, f)), { recursive: true })
      writeFileSync(join(r.other, f), t)
    }
    spawnSync('git', ['add', '-A'], { cwd: r.other, env })
    spawnSync('git', ['commit', '-qm', 'change'], { cwd: r.other, env })
    return spawnSync('git', ['push', '-q', 'origin', `HEAD:refs/heads/${branch}`], {
      cwd: r.other,
      env,
      encoding: 'utf8',
    })
  }

  // ---- Delphi's personal-ok stamp: an annotated tag at refs/personal-ok/<tip>, peeled to <tip>, lets a machine with no
  // private list land a handoff, when the rebase keeps every patch-id.
  const NEEDS_LIST = 'landing a handoff needs the private list'
  const CHANGED = 'the rebase changed the stamped commits; a machine with the private list lands it'
  const ten = (n3 = 'three') => `one\ntwo\n${n3}\nfour\nfive\nsix\nseven\neight\nnine\nten\n`
  const tipOf = (r: ReturnType<typeof setup>, name: string) =>
    r.ok(r.origin, 'rev-parse', `refs/heads/handoff/hestia/${name}`)
  /** A stamp on the remote, made by hand in the bare origin: an annotated tag object at refs/personal-ok/<ref name>. */
  const stamp = (r: ReturnType<typeof setup>, named: string, peeled: string) => {
    r.ok(r.origin, 'tag', '-a', '-m', 'personal-ok', 'stamp-tmp', peeled)
    r.ok(r.origin, 'update-ref', `refs/personal-ok/${named}`, r.ok(r.origin, 'rev-parse', 'refs/tags/stamp-tmp'))
    r.ok(r.origin, 'tag', '-d', 'stamp-tmp')
  }
  /** main gets a file of ten lines, the handoff changes line 6 of it, and main then changes line 3 (inside line 6's context). */
  const shiftedContext = (r: ReturnType<typeof setup>, name: string) => {
    r.change(r.other, { 'apps/web/src/ctx.ts': ten() })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    const h = handOff(r, `handoff/hestia/${name}`, { 'apps/web/src/ctx.ts': ten().replace('six', 'SIX') })
    expect(h.status, h.stderr).toBe(0)
    r.ok(r.other, 'checkout', '-q', 'HEAD~1')
    r.change(r.other, { 'apps/web/src/ctx.ts': ten('THREE') })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
  }
  const landed = (r: ReturnType<typeof setup>, name: string) =>
    r.git(r.origin, 'rev-parse', '--verify', '-q', `refs/heads/handoff/hestia/${name}`).status !== 0

  it('a stamp that is not for this tip is refused: named for it but peeled elsewhere', () => {
    const r = setup()
    expect(handOff(r, 'handoff/hestia/other', { 'apps/web/src/h.ts': 'x\n' }).status).toBe(0)
    const tip = tipOf(r, 'other')
    const base = r.ok(r.origin, 'rev-parse', 'main')
    stamp(r, tip, base) // the ref is named for the tip but its tag points at main
    const a = r.gatePush({}, ['--from', 'origin/handoff/hestia/other'])
    expect(a.code).toBe(1)
    expect(a.err).toContain(NEEDS_LIST)
    expect(a.err).toContain('not for this exact commit')
    expect(landed(r, 'other')).toBe(false)
    expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(base)
  })

  it('a stamp whose rebase changes a commit patch-id (main changed a line inside its context) is refused', () => {
    const r = setup()
    shiftedContext(r, 'ctx')
    const tip = tipOf(r, 'ctx')
    stamp(r, tip, tip)
    const before = r.ok(r.origin, 'rev-parse', 'main')
    const p = r.gatePush({}, ['--from', 'origin/handoff/hestia/ctx'])
    expect(p.code).toBe(1)
    expect(p.err).toContain(CHANGED)
    expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(before)
    expect(landed(r, 'ctx')).toBe(false)
    expect(r.calls()).not.toContain(TYPECHECK) // refused before any gate ran
  })

  it('a commit added to the handoff while it lands is kept: the branch is deleted only if it holds what landed', () => {
    const r = setup()
    expect(handOff(r, 'handoff/hestia/more', { 'apps/web/src/h.ts': 'x\n' }).status).toBe(0)
    const more = `cd '${r.other}' && echo more > apps/web/src/i.ts && git add -A && git commit -qm more && git push -q --no-verify origin HEAD:refs/heads/handoff/hestia/more`
    const p = r.gatePush({ ...landing(r), ON_TYPECHECK: more }, ['--from', 'origin/handoff/hestia/more'])
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('was not deleted')
    expect(r.ok(r.origin, 'log', '-1', '--format=%s', 'refs/heads/handoff/hestia/more')).toBe('more')
  })
})
