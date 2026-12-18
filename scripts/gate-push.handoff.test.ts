// Part of what was gate-push.test.ts (helpers: gate-push-helpers.ts).
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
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
  const handOff = (
    r: ReturnType<typeof setup>,
    branch: string,
    files: Record<string, string>,
    o: { list?: boolean; author?: string } = {},
  ) => {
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
    const env = { ...(o.list === false ? r.env : listed(r)), ...(o.author ? { GIT_AUTHOR_NAME: o.author } : {}) }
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

  it('a handoff branch takes the personal-data check only, not the gate', () => {
    const r = setup()
    rmSync(join(r.T, 'calls.log'), { force: true })
    const p = handOff(r, 'handoff/hestia/hooks', { 'apps/web/src/h.ts': 'from hestia\n' })
    expect(p.status, p.stderr).toBe(0)
    expect(p.stderr).toContain('a handoff branch: the personal-data check passed')
    expect(r.calls()).toEqual([]) // no typecheck, no lint, no suites
  })

  it('personal data in a handoff is refused (the check is always on)', () => {
    const r = setup()
    const p = handOff(r, 'handoff/hestia/leak', { 'docs/n.md': `mail ${['jo.smith', '@', 'gmail.com'].join('')}\n` })
    expect(p.stderr).not.toContain('no private list for it')
    expect(p.status).not.toBe(0)
    expect(p.stderr).toContain('the personal-data check failed')
  })

  it('a machine landing a handoff is not told to hand it off again (the small-machine notice is for the one who wrote it)', () => {
    const r = setup()
    const h = handOff(r, 'handoff/hestia/bridge', { 'apps/bridge/src/x.ts': 'from hestia\n' })
    expect(h.status, h.stderr).toBe(0)
    // the notice comes with the plan, before the suites run: what the gate does after does not matter here
    const land = r.gatePush({ ...landing(r), GATE_CORES: '2' }, ['--from', 'origin/handoff/hestia/bridge'])
    expect(land.err).toContain('landing origin/handoff/hestia/bridge')
    expect(land.err).not.toContain('the whole bridge suite runs')
    const own = setup()
    own.change(own.clone, { 'apps/bridge/src/x.ts': 'mine\n' })
    expect(own.gatePush({ GATE_CORES: '2' }).err).toContain('the whole bridge suite runs for this change')
  })

  it('only that namespace: another branch, or a handoff name of another shape, still gets the gate or is refused', () => {
    const r = setup()
    const other = handOff(r, 'feature/x', { 'apps/web/src/h.ts': 'x\n' })
    expect(other.stderr).not.toContain('a handoff branch')
    expect(other.stderr).toContain('gate: REFUSED: no node_modules here') // the gate ran, as for any branch
    expect(other.status).not.toBe(0)
    const bad = spawnSync('git', ['push', '-q', 'origin', 'HEAD:refs/heads/handoff/hestia'], {
      cwd: r.other,
      env: listed(r),
      encoding: 'utf8',
    })
    expect(bad.status).not.toBe(0)
    expect(bad.stderr).toContain('a handoff branch is refs/heads/handoff/<machine>/<name>')
  })

  it('--from lands it: rebased onto main, the full gate, pushed by sha with its author, the branch deleted, back where it was', () => {
    const r = setup()
    const h = handOff(r, 'handoff/hestia/hooks', { 'apps/web/src/h.ts': 'from hestia\n' }, { author: 'Hestia' })
    expect(h.status, h.stderr).toBe(0)
    r.ok(r.other, 'checkout', '-q', 'HEAD~1') // a commit lands on main meanwhile
    r.change(r.other, { 'docs/z.md': 'meanwhile\n' })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    r.ok(r.clone, 'checkout', '-q', '-b', 'mine')
    const p = r.gatePush(landing(r), ['--from', 'origin/handoff/hestia/hooks'])
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('landing origin/handoff/hestia/hooks')
    expect(r.calls()).toContain(TYPECHECK)
    expect(r.ok(r.origin, 'log', '-2', '--format=%s', 'main').split('\n')).toEqual(['change', 'change'])
    expect(r.ok(r.origin, 'show', 'main:apps/web/src/h.ts')).toBe('from hestia')
    expect(r.ok(r.origin, 'show', 'main:docs/z.md')).toBe('meanwhile')
    expect(r.ok(r.origin, 'log', '-1', '--format=%an', 'main')).toBe('Hestia') // its author, not the landing machine's
    expect(r.git(r.origin, 'rev-parse', '--verify', '-q', 'refs/heads/handoff/hestia/hooks').status).not.toBe(0) // deleted
    expect(r.ok(r.clone, 'symbolic-ref', '--short', 'HEAD')).toBe('mine') // back on its own branch
  })

  it('--from takes only a handoff branch: never main or another branch', () => {
    const r = setup()
    for (const from of ['origin/main', 'origin/feature/x', 'origin/handoff/hestia', 'upstream/handoff/a/b']) {
      const p = r.gatePush({}, ['--from', from])
      expect(p.code, from).toBe(1)
      expect(p.err).toContain('--from takes origin/handoff/<machine>/<name>')
    }
  })

  it('CI does not build handoff branches: pushes run for main only', () => {
    const wf = readFileSync(join(repoRoot, '.github/workflows/ci-runner.yml'), 'utf8')
    const push = /\n {2}push:\n {4}branches: \[([^\]]*)\]/.exec(wf)
    expect(push?.[1]).toBe('main')
  })

  it('with no private list a handoff still goes, on the generic rules, and says the private-list scan is at landing', () => {
    const r = setup()
    const p = handOff(r, 'handoff/hestia/nolist', { 'apps/web/src/h.ts': 'x\n' }, { list: false })
    expect(p.status, p.stderr).toBe(0)
    expect(p.stderr).toContain('the private-list scan happens at landing')
    const leak = handOff(
      r,
      'handoff/hestia/nolist2',
      { 'docs/n.md': `mail ${['jo.smith', '@', 'gmail.com'].join('')}\n` },
      { list: false },
    )
    expect(leak.status).not.toBe(0) // a generic hit still refuses
  })

  it('the landing machine must have the private list, or --from refuses', () => {
    const r = setup()
    expect(handOff(r, 'handoff/hestia/x', { 'apps/web/src/h.ts': 'x\n' }).status).toBe(0)
    const p = r.gatePush({ CHECK_EXTRA_RULES: '' }, ['--from', 'origin/handoff/hestia/x'])
    expect(p.code).toBe(1)
    expect(p.err).toContain('landing a handoff needs the private list')
    expect(r.git(r.origin, 'rev-parse', '--verify', '-q', 'refs/heads/handoff/hestia/x').status).toBe(0) // left for another
  })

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

  it('a valid stamp (an annotated tag peeled to the exact tip) lets a machine with no private list land a handoff', () => {
    const r = setup()
    expect(handOff(r, 'handoff/hestia/ok', { 'apps/web/src/h.ts': 'from hestia\n' }).status).toBe(0)
    const tip = tipOf(r, 'ok')
    stamp(r, tip, tip)
    r.ok(r.other, 'checkout', '-q', 'HEAD~1') // a commit lands on main meanwhile: a clean rebase
    r.change(r.other, { 'docs/z.md': 'meanwhile\n' })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    const p = r.gatePush({}, ['--from', 'origin/handoff/hestia/ok'])
    expect(p.code, p.err).toBe(0)
    expect(p.err).not.toContain(NEEDS_LIST)
    expect(r.ok(r.origin, 'show', 'main:apps/web/src/h.ts')).toBe('from hestia')
    expect(r.ok(r.origin, 'show', 'main:docs/z.md')).toBe('meanwhile')
    expect(landed(r, 'ok')).toBe(true)
    // the stamp was fetched into a ref of this machine's own
    expect(r.ok(r.clone, 'rev-parse', `refs/personal-ok-remote/${tip}^{commit}`)).toBe(tip)
  })

  it('a stamp lands a handoff of several commits when the rebase keeps each patch-id', () => {
    const r = setup()
    expect(handOff(r, 'handoff/hestia/two', { 'apps/web/src/h.ts': 'one\n' }).status).toBe(0)
    r.change(r.other, { 'apps/web/src/i.ts': 'two\n' })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:refs/heads/handoff/hestia/two')
    const tip = tipOf(r, 'two')
    stamp(r, tip, tip)
    r.ok(r.other, 'checkout', '-q', 'HEAD~2')
    r.change(r.other, { 'docs/z.md': 'meanwhile\n' })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    const p = r.gatePush({}, ['--from', 'origin/handoff/hestia/two'])
    expect(p.code, p.err).toBe(0)
    expect(r.ok(r.origin, 'show', 'main:apps/web/src/i.ts')).toBe('two')
  })

  it('a stamp that is not for this tip is refused: named for it but peeled elsewhere, or for another sha', () => {
    const r = setup()
    expect(handOff(r, 'handoff/hestia/other', { 'apps/web/src/h.ts': 'x\n' }).status).toBe(0)
    const tip = tipOf(r, 'other')
    const base = r.ok(r.origin, 'rev-parse', 'main')
    stamp(r, tip, base) // the ref is named for the tip but its tag points at main
    const a = r.gatePush({}, ['--from', 'origin/handoff/hestia/other'])
    expect(a.code).toBe(1)
    expect(a.err).toContain(NEEDS_LIST)
    expect(a.err).toContain('not for this exact commit')
    r.ok(r.origin, 'update-ref', '-d', `refs/personal-ok/${tip}`)
    stamp(r, base, tip) // a stamp named for another sha, whose tag does peel to the tip
    const b = r.gatePush({}, ['--from', 'origin/handoff/hestia/other'])
    expect(b.code).toBe(1)
    expect(b.err).toContain(NEEDS_LIST)
    expect(landed(r, 'other')).toBe(false)
    expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(base)
  })

  it('a lightweight tag, or a stamp ref that is a commit, is refused', () => {
    const r = setup()
    expect(handOff(r, 'handoff/hestia/light', { 'apps/web/src/h.ts': 'x\n' }).status).toBe(0)
    const tip = tipOf(r, 'light')
    r.ok(r.origin, 'update-ref', `refs/personal-ok/${tip}`, tip) // a ref straight at the commit: what a lightweight tag is
    const p = r.gatePush({}, ['--from', 'origin/handoff/hestia/light'])
    expect(p.code).toBe(1)
    expect(p.err).toContain(NEEDS_LIST)
    expect(p.err).toContain('not an annotated tag')
    expect(landed(r, 'light')).toBe(false)
  })

  it('no stamp at all still needs the private list, and a local ref of the stamp name is never trusted', () => {
    const r = setup()
    expect(handOff(r, 'handoff/hestia/none', { 'apps/web/src/h.ts': 'x\n' }).status).toBe(0)
    const tip = tipOf(r, 'none')
    // forged here by hand: a good annotated tag in this checkout's own stamp namespace, and nothing on the remote
    r.ok(r.clone, 'fetch', '-q', 'origin', 'refs/heads/handoff/hestia/none')
    r.ok(r.clone, 'tag', '-a', '-m', 'forged', 'forged-tmp', tip)
    r.ok(r.clone, 'update-ref', `refs/personal-ok-remote/${tip}`, r.ok(r.clone, 'rev-parse', 'refs/tags/forged-tmp'))
    r.ok(r.clone, 'update-ref', `refs/personal-ok/${tip}`, r.ok(r.clone, 'rev-parse', 'refs/tags/forged-tmp'))
    const p = r.gatePush({}, ['--from', 'origin/handoff/hestia/none'])
    expect(p.code).toBe(1)
    expect(p.err).toContain(NEEDS_LIST)
    expect(landed(r, 'none')).toBe(false)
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

  it('a stamp whose rebase drops a commit that main already has is refused', () => {
    const r = setup()
    expect(handOff(r, 'handoff/hestia/dup', { 'apps/web/src/h.ts': 'same\n' }).status).toBe(0)
    const tip = tipOf(r, 'dup')
    stamp(r, tip, tip)
    r.ok(r.other, 'checkout', '-q', 'HEAD~1')
    // the same change as a DIFFERENT commit: its own message, so it can't collide with the handoff's commit (same tree,
    // parent, author and second would give the very same sha, and then the rebase drops nothing)
    writeFileSync(join(r.other, 'apps/web/src/h.ts'), 'same\n')
    r.ok(r.other, 'add', '-A')
    r.ok(r.other, 'commit', '-qm', 'the same change, another commit')
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    expect(r.ok(r.other, 'rev-parse', 'HEAD').trim()).not.toBe(tip)
    const p = r.gatePush({}, ['--from', 'origin/handoff/hestia/dup'])
    expect(p.code).toBe(1)
    expect(p.err).toContain(CHANGED)
    expect(landed(r, 'dup')).toBe(false)
  })

  it('a stamp is checked again at the requeue rebase in the lease loop: main moves during the gate', () => {
    const r = setup()
    r.change(r.other, { 'apps/web/src/ctx.ts': ten() })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    expect(handOff(r, 'handoff/hestia/loop', { 'apps/web/src/ctx.ts': ten().replace('six', 'SIX') }).status).toBe(0)
    const tip = tipOf(r, 'loop')
    stamp(r, tip, tip)
    const shift = `cd '${r.other}' && git fetch -q && git checkout -q --detach origin/main && printf '%s' '${ten('THREE')}' > apps/web/src/ctx.ts && git add -A && git commit -qm shift && git push -q --no-verify origin HEAD:main`
    const p = r.gatePush({ ON_TYPECHECK: shift }, ['--from', 'origin/handoff/hestia/loop'])
    expect(p.code).toBe(1)
    expect(p.err).toContain(CHANGED)
    expect(landed(r, 'loop')).toBe(false)
  })

  it('a stamp still lands when main moves during the gate and the rebase keeps the patch-ids', () => {
    const r = setup()
    expect(handOff(r, 'handoff/hestia/race', { 'apps/web/src/h.ts': 'from hestia\n' }).status).toBe(0)
    const tip = tipOf(r, 'race')
    stamp(r, tip, tip)
    // other's own main holds the handoff commit: main moves from origin/main, never from there
    const moves = `cd '${r.other}' && git fetch -q && git checkout -q --detach origin/main && echo q > docs/q.md && git add -A && git commit -qm q && git push -q --no-verify origin HEAD:main`
    const p = r.gatePush({ ON_TYPECHECK: moves }, ['--from', 'origin/handoff/hestia/race'])
    expect(p.code, p.err).toBe(0)
    expect(r.ok(r.origin, 'show', 'main:apps/web/src/h.ts')).toBe('from hestia')
    expect(r.ok(r.origin, 'show', 'main:docs/q.md')).toBe('q')
  })

  it('a machine with the private list ignores stamps: it scans as before, patch-ids or not, and fetches none', () => {
    const r = setup()
    shiftedContext(r, 'listed')
    const tip = tipOf(r, 'listed')
    r.ok(r.origin, 'update-ref', `refs/personal-ok/${tip}`, tip) // a bad stamp: it must make no difference
    const p = r.gatePush(landing(r), ['--from', 'origin/handoff/hestia/listed'])
    expect(p.code, p.err).toBe(0)
    expect(p.err).not.toContain(CHANGED)
    expect(r.git(r.clone, 'for-each-ref', 'refs/personal-ok-remote').stdout.trim()).toBe('')
    expect(landed(r, 'listed')).toBe(true)
  })

  it('an ordinary push, with no --from, is not held to patch-ids and needs no stamp', () => {
    const r = setup()
    r.change(r.other, { 'apps/web/src/ctx.ts': ten() })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    r.ok(r.clone, 'pull', '-q')
    r.change(r.clone, { 'apps/web/src/ctx.ts': ten().replace('six', 'SIX') })
    r.change(r.other, { 'apps/web/src/ctx.ts': ten('THREE') })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    const p = r.gatePush()
    expect(p.code, p.err).toBe(0)
    expect(r.ok(r.origin, 'show', 'main:apps/web/src/ctx.ts')).toBe(ten('THREE').replace('six', 'SIX').trimEnd())
  })

  it('a handoff may not change the push path, at the hook or at landing', () => {
    const r = setup()
    const p = handOff(r, 'handoff/hestia/gate', { 'scripts/gate.sh': '#!/bin/sh\nexit 0\n' })
    expect(p.status).not.toBe(0)
    expect(p.stderr).toContain('a handoff may not change the push path')
    // pushed past the hook anyway: the landing machine refuses it too
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:refs/heads/handoff/hestia/gate')
    const l = r.gatePush(landing(r), ['--from', 'origin/handoff/hestia/gate'])
    expect(l.code).toBe(1)
    expect(l.err).toContain('changes the push path')
  })

  it('the push-path guard holds on a large handoff and ignores case (no early-exit pipe, no Scripts/Gate.sh)', () => {
    const r = setup()
    // package.json: a file the hook does not itself run (an edited hook in the handing clone would run in its place)
    const many: Record<string, string> = { 'package.json': '{}\n' }
    for (let i = 0; i < 3000; i++) many[`apps/web/src/m/f${i}.ts`] = `${i}\n`
    const p = handOff(r, 'handoff/hestia/big', many)
    expect(p.status).not.toBe(0)
    expect(p.stderr).toContain('a handoff may not change the push path')
    const q = handOff(r, 'handoff/hestia/case', { 'apps/web/Vitest.config.ts': 'export default {}\n' }) // nested, any case
    expect(q.status).not.toBe(0)
    expect(q.stderr).toContain('a handoff may not change the push path')
  })

  it('--from after the remote is still --from', () => {
    const r = setup()
    const p = r.gatePush({}, ['origin', '--from', 'origin/main'])
    expect(p.code).toBe(1)
    expect(p.err).toContain('--from takes origin/handoff/<machine>/<name>')
  })

  it('a landing that fails keeps the handoff branch and goes back to the branch it was on', () => {
    const r = setup()
    expect(handOff(r, 'handoff/hestia/red', { 'apps/web/src/h.ts': 'x\n' }).status).toBe(0)
    r.ok(r.clone, 'checkout', '-q', '-b', 'mine')
    const p = r.gatePush({ ...landing(r), FAIL: '1' }, ['--from', 'origin/handoff/hestia/red'])
    expect(p.code).toBe(1)
    expect(r.git(r.origin, 'rev-parse', '--verify', '-q', 'refs/heads/handoff/hestia/red').status).toBe(0) // kept
    expect(r.ok(r.clone, 'symbolic-ref', '--short', 'HEAD')).toBe('mine')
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

  it('--from with nothing after it is refused, never a push of the current branch', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const before = r.ok(r.origin, 'rev-parse', 'main')
    const p = r.gatePush({}, ['--from'])
    expect(p.code).toBe(1)
    expect(p.err).toContain('none was given')
    expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(before)
  })
})

describe('the queue and the stamp, under the lease', () => {
  it('a wait ref from the future (a clock far ahead, or forged) holds nobody up', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const empty = r.ok(r.other, 'hash-object', '-t', 'tree', '/dev/null')
    const far = Math.floor(Date.now() / 1000) + 86_400
    const sha = r.ok(
      r.other,
      'commit-tree',
      empty,
      '-m',
      `talos push wait\n\nmachine=titan\nsince=1\nseen=${far}\npid=1`,
    )
    r.ok(r.other, 'push', '-q', 'origin', `${sha}:refs/locks/wait/titan`)
    const p = r.gatePush({ GATE_PUSH_POLL_S: '1' })
    expect(p.code, p.err).toBe(0)
    expect(p.err).not.toContain('waited longer')
  })

  it('a stamp grown old while waiting is renewed by the cheap checks under the lease, so the hook does not gate again', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const p = r.gatePush({ GATE_PUSH_STAMP_FRESH_S: '0', GATE_PUSH_TRACE: '1' })
    // seen once, only inside a real gate --push (docs/FOLLOWUPS.md): on a failure, everything that decides the branch
    const stamp = () => {
      try {
        return readFileSync(join(r.clone, '.git', 'talos-gate.pass'), 'utf8')
      } catch (e) {
        return String(e)
      }
    }
    const diag = () =>
      [p.err, `origin refs:\n${r.git(r.clone, 'ls-remote', 'origin').stdout}`, `stamp: ${stamp()}`].join('\n')
    expect(p.code, diag()).toBe(0)
    expect(p.err, diag()).toContain('the cheap checks again to renew its stamp')
    expect(p.err, diag()).toContain('not run again') // the hook trusted the renewed stamp
    expect(r.calls().filter((c) => c === TYPECHECK)).toHaveLength(2) // the full gate, then the cheap checks
  })
})

describe('every race says why, naming the commit that decided it', () => {
  it('a requeue prints the commit and what this change ran; a cheap pass says why it stands', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const p = r.gatePush({ ON_TYPECHECK: r.otherPushes('apps/web/package.json') })
    expect(p.code, p.err).toBe(0)
    expect(p.err).toMatch(
      /requeue 1 of 2\)\. Why: 1 new commit\(s\), first [0-9a-f]{7,} other, and this change ran vitest/,
    )
    const w = setup()
    w.change(w.clone, { 'docs/mine.md': 'my words\n' })
    const q = w.gatePush({ ON_TYPECHECK: w.otherPushes('docs/news.md') })
    expect(q.code, q.err).toBe(0)
    expect(q.err).toContain(
      'its passing run stands (words on both sides, none the same file (1 new commit(s))): only typecheck',
    )
  })
})

describe('--red-main: a fix for a red main goes first, once per machine per red, only when the statuses say red', () => {
  /** GitHub's statuses, as the tests' stand-in: one file per commit, "<context><TAB><state>[<TAB><description>]" lines. */
  const statuses = (
    r: ReturnType<typeof setup>,
    rows: Record<string, Array<[string, string] | [string, string, string]>>,
  ) => {
    const dir = join(r.T, 'statuses')
    mkdirSync(dir, { recursive: true })
    for (const [sha, list] of Object.entries(rows))
      writeFileSync(join(dir, sha), list.map((x) => x.join('\t')).join('\n'))
    return { GATE_PUSH_TEST_STATUSES: dir }
  }
  const GREEN: Array<[string, string]> = [
    ['local-ci/check', 'success'],
    ['local-ci/vitest', 'success'],
    ['report-ci/linux', 'success'],
  ]
  const tip = (r: ReturnType<typeof setup>) => {
    r.ok(r.clone, 'fetch', '-q', 'origin')
    return r.ok(r.clone, 'rev-parse', 'origin/main')
  }
  const claimWaiting = (r: ReturnType<typeof setup>, machine: string, since: number, red: string) => {
    const empty = r.ok(r.other, 'hash-object', '-t', 'tree', '/dev/null')
    const now = Math.floor(Date.now() / 1000)
    const sha = r.ok(
      r.other,
      'commit-tree',
      empty,
      '-m',
      `talos push wait\n\nmachine=${machine}\nsince=${since}\nseen=${now}\npid=1\nred_main=${red}`,
    )
    r.ok(r.other, 'push', '-q', '--force', 'origin', `${sha}:refs/locks/wait/${machine}`)
  }

  it('refuses when main is green, or its newest finished run cannot be found', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const t = tip(r)
    for (const env of [statuses(r, { [t]: GREEN }), statuses(r, {})]) {
      const p = r.gatePush(env, ['--red-main'])
      expect(p.code).toBe(1)
      expect(p.err).toContain('--red-main: main is not red')
    }
    // and says which: green at a named commit, or no finished run at all (a fresh setup: statuses() only ever adds files)
    expect(r.gatePush(statuses(r, { [t]: GREEN }), ['--red-main']).err).toContain(
      `--red-main: main is not red: its newest finished CI run (${t.slice(0, 7)}) has no failed status`,
    )
    const u = setup()
    u.change(u.clone, { 'apps/web/src/b.ts': 'y\n' })
    expect(u.gatePush(statuses(u, {}), ['--red-main']).err).toContain(
      '--red-main: main is not red: no finished CI run on its last 20 commits',
    )
  })

  it("reads GitHub for a remote whose https address carries credentials (Titan's origin), not only for a bare one", () => {
    // repo_slug names the repository for `gh api`; with credentials in the address it used to be empty, so the statuses were
    // "unreadable" and every --red-main was refused as "main is not red"
    const r = setup()
    const src = readFileSync(join(r.clone, 'scripts', 'gate-push.sh'), 'utf8')
    const fn = src.split('\n').find((l) => l.startsWith('repo_slug() {')) as string
    expect(fn).toBeDefined()
    const slugOf = (url: string) => {
      r.ok(r.clone, 'remote', 'set-url', 'origin', url)
      const s = spawnSync('bash', ['-c', `REMOTE=origin; ${fn}\nrepo_slug`], { cwd: r.clone, encoding: 'utf8' })
      return s.stdout.trim()
    }
    const at = '@' // spelled apart: a user@host literal reads as an address to the personal-data scan
    expect(slugOf('https://github.com/owner/repo.git')).toBe('owner/repo')
    expect(slugOf(`https://x-access-token:not-a-real-token${at}github.com/owner/repo.git`)).toBe('owner/repo')
    expect(slugOf(`https://someone${at}github.com/owner/repo`)).toBe('owner/repo')
    expect(slugOf(`git${at}github.com:owner/repo.git`)).toBe('owner/repo')
    expect(slugOf(`ssh://git${at}github.com/owner/repo.git`)).toBe('owner/repo')
    expect(slugOf('https://github.com.evil.example/owner/repo.git')).toBe('')
    expect(slugOf(`https://a${at}b${at}github.com/owner/repo.git`)).toBe('')
  })

  it('a report-only red (report-ci/*, which does not gate) is never main red: --red-main is refused, and no jump is made', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const t = tip(r)
    for (const ctx of ['report-ci/linux', 'report-ci/check', 'report-ci/fast']) {
      const reportRed: Array<[string, string]> = [...GREEN.slice(0, 2), [ctx, 'failure']]
      const p = r.gatePush(statuses(r, { [t]: reportRed }), ['--red-main'])
      expect(p.code, ctx).not.toBe(0)
      expect(p.err).toContain(
        `--red-main: main is not red: its newest finished CI run (${t.slice(0, 7)}) has no failed status`,
      )
    }
    expect(r.ok(r.clone, 'ls-remote', 'origin', `refs/locks/red-main/cyclops/${t}`)).toBe('')
    expect(r.calls().some((c) => c.startsWith('jump '))).toBe(false)
  })

  it('a red local-ci/quick (a push in CI_PUSH_MODE=quick) is main red: --red-main goes first, naming quick; a passing one is not red', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const t = tip(r)
    const p = r.gatePush(statuses(r, { [t]: [['local-ci/quick', 'failure']] }), ['--red-main'])
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain(`red-main: cyclops goes first for red ${t.slice(0, 7)} (local-ci/quick)`)
    expect(
      r.calls().some((c) => c.startsWith('jump ')),
      r.calls().join('\n'),
    ).toBe(true)
    // a quick pass is a finished run with nothing failed: not red
    const u = setup()
    u.change(u.clone, { 'apps/web/src/b.ts': 'y\n' })
    const tu = tip(u)
    const q = u.gatePush(statuses(u, { [tu]: [['local-ci/quick', 'success']] }), ['--red-main'])
    expect(q.code).toBe(1)
    expect(q.err).toContain(
      `--red-main: main is not red: its newest finished CI run (${tu.slice(0, 7)}) has no failed status`,
    )
  })

  it('R2-1: a local-ci/quick error (the Mac slept, a cancel, a sweep) is no verdict: not red, --red-main refuses it like a commit with no run', () => {
    for (const why of [
      'the Mac slept during the run; result not trusted, re-run',
      'ended before this job reported (cancelled or interrupted); re-run',
    ]) {
      const r = setup()
      r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
      const t = tip(r)
      const p = r.gatePush(statuses(r, { [t]: [['local-ci/quick', 'error', why]] }), ['--red-main'])
      expect(p.code, why).toBe(1)
      expect(p.err).toContain('--red-main: main is not red: no finished CI run on its last 20 commits')
      expect(p.err).not.toContain('goes first')
    }
  })

  it('a gating red beside a report-only red is red, and names only the gating context', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const t = tip(r)
    const red: Array<[string, string]> = [
      ['local-ci/check', 'failure'],
      GREEN[1] as [string, string],
      ['report-ci/linux', 'failure'],
    ]
    const p = r.gatePush(statuses(r, { [t]: red }), ['--red-main'])
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain(`red-main: cyclops goes first for red ${t.slice(0, 7)} (local-ci/check)`)
    expect(p.err).not.toContain('report-ci/linux')
    expect(
      r.calls().some((c) => c.startsWith('jump ')),
      r.calls().join('\n'),
    ).toBe(true)
  })

  it('an unfinished newest run is passed over for the newest finished one', () => {
    const r = setup()
    const base = tip(r)
    r.ok(r.other, 'pull', '-q')
    r.change(r.other, { 'apps/relay/src/x.ts': 'x\n' })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    r.ok(r.clone, 'pull', '-q', '--rebase')
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const t = tip(r)
    const env = statuses(r, {
      [t]: [['local-ci/check', 'pending'], ...GREEN.slice(1)],
      [base]: [['local-ci/check', 'failure'], ...GREEN.slice(1)],
    })
    const p = r.gatePush(env, ['--red-main'])
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain(`goes first for red ${base.slice(0, 7)} (local-ci/check)`)
  })

  // Commits CI skipped (only report-ci/superseded) or whose run was cancelled (local-ci error "not tested: ...") are not a verdict:
  // walked past like a commit with nothing yet, so the run below them decides
  const stack = (r: ReturnType<typeof setup>) => {
    const base = tip(r)
    const mid: string[] = []
    for (const f of ['x', 'y']) {
      r.ok(r.other, 'pull', '-q')
      r.change(r.other, { [`apps/relay/src/${f}.ts`]: `${f}\n` })
      r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
      r.ok(r.clone, 'fetch', '-q', 'origin')
      mid.push(r.ok(r.clone, 'rev-parse', 'origin/main'))
    }
    r.ok(r.clone, 'pull', '-q', '--rebase')
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    return { base, mid, t: tip(r) }
  }
  const SKIPPED: Array<[string, string, string]> = [
    ['report-ci/superseded', 'success', "not tested: superseded by 1234567; CI tests main's newest commit"],
  ]
  const CANCELLED: Array<[string, string, string]> = [
    ['local-ci/check', 'error', 'not tested: run cancelled before this job reported (on delphi); re-run'],
    ['local-ci/vitest', 'error', 'not tested: run cancelled before this job reported (on delphi); re-run'],
  ]

  it('superseded-only and cancelled commits on top of a red one: main is red (a commit with nothing yet is skipped too)', () => {
    const r = setup()
    const { base, mid, t } = stack(r)
    const env = statuses(r, {
      // t: nothing yet
      [mid[1]]: SKIPPED,
      [mid[0]]: CANCELLED,
      [base]: [['local-ci/check', 'failure'], ...GREEN.slice(1)],
    })
    const p = r.gatePush(env, ['--red-main'])
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain(`goes first for red ${base.slice(0, 7)} (local-ci/check)`)
    expect(t).not.toBe(base)
  })

  it('superseded-only and cancelled commits on top of a green one: main is not red', () => {
    const r = setup()
    const { base, mid } = stack(r)
    const env = statuses(r, { [mid[1]]: CANCELLED, [mid[0]]: SKIPPED, [base]: GREEN })
    const p = r.gatePush(env, ['--red-main'])
    expect(p.code).toBe(1)
    expect(p.err).toContain('--red-main: main is not red')
  })

  it('a cancelled run that already has a failure is red there', () => {
    const r = setup()
    const { base, mid } = stack(r)
    const env = statuses(r, {
      [mid[1]]: [CANCELLED[0], ['local-ci/vitest', 'failure', 'failed on lemnos']],
      [mid[0]]: SKIPPED,
      [base]: GREEN,
    })
    const p = r.gatePush(env, ['--red-main'])
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain(`goes first for red ${mid[1].slice(0, 7)} (local-ci/vitest)`)
  })

  it('once per machine per red: a second --red-main for the same red is refused', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const t = tip(r)
    const env = statuses(r, { [t]: [['local-ci/check', 'failure']] })
    expect(r.gatePush(env, ['--red-main']).code).toBe(0)
    r.change(r.clone, { 'apps/web/src/c.ts': 'z\n' })
    // main moved (this push), but the statuses still name the old red as the newest finished run
    const p = r.gatePush(env, ['--red-main'])
    expect(p.code).toBe(1)
    expect(p.err).toContain(`cyclops went first once already for the red at ${t.slice(0, 7)}`)
  })

  it('in the queue: a checked red claim goes before an older waiter; a claim for another sha does not', () => {
    // this machine with --red-main does not wait for hestia, who has waited ten minutes
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const t = tip(r)
    const env = statuses(r, { [t]: [['local-ci/check', 'failure']] })
    const now = Math.floor(Date.now() / 1000)
    claimWaiting(r, 'hestia', now - 600, 'f'.repeat(40)) // a claim for a red nobody sees: an ordinary waiter
    const empty = r.ok(r.other, 'hash-object', '-t', 'tree', '/dev/null')
    const plain = r.ok(
      r.other,
      'commit-tree',
      empty,
      '-m',
      `talos push wait\n\nmachine=titan\nsince=${now - 600}\nseen=${now}\npid=1`,
    )
    r.ok(r.other, 'push', '-q', '--force', 'origin', `${plain}:refs/locks/wait/titan`)
    const p = r.gatePush({ ...env, GATE_PUSH_POLL_S: '1', GATE_PUSH_WAIT_S: '5' }, ['--red-main'])
    expect(p.code, p.err).toBe(0)
    expect(p.err).not.toContain('waited longer')
    // and a plain push lets a checked red claim go first, saying so once; a false one it orders by its place
    const s = setup()
    s.change(s.clone, { 'apps/web/src/b.ts': 'y\n' })
    const u = tip(s)
    const envS = statuses(s, { [u]: [['local-ci/check', 'failure']] })
    claimWaiting(s, 'hestia', Math.floor(Date.now() / 1000) + 60, u) // came later, but main is red at u
    const q = s.gatePush({ ...envS, GATE_PUSH_POLL_S: '1', GATE_PUSH_WAIT_S: '3' })
    expect(q.code).toBe(1)
    expect(q.err.match(/hestia goes ahead: main is red at/g) ?? []).toHaveLength(1)
    const v = setup()
    v.change(v.clone, { 'apps/web/src/b.ts': 'y\n' })
    const w = tip(v)
    const envV = statuses(v, { [w]: [['local-ci/check', 'failure']] })
    claimWaiting(v, 'hestia', Math.floor(Date.now() / 1000) + 60, 'e'.repeat(40)) // came later, false claim
    const x = v.gatePush({ ...envV, GATE_PUSH_POLL_S: '1' })
    expect(x.code, x.err).toBe(0)
    expect(x.err).not.toContain('goes ahead')
  })

  it('an error state is red; a status that cannot be read, or a stand-in behind a push address elsewhere, is not', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const t = tip(r)
    expect(r.gatePush(statuses(r, { [t]: [['local-ci/check', 'error']] }), ['--red-main']).code).toBe(0)
    const u = setup()
    u.change(u.clone, { 'apps/web/src/b.ts': 'y\n' })
    const tu = tip(u)
    const env = statuses(u, { [tu]: [['local-ci/check', 'failure']] })
    writeFileSync(join(env.GATE_PUSH_TEST_STATUSES, `${tu}.unreadable`), '')
    const p = u.gatePush(env, ['--red-main'])
    expect(p.code).toBe(1)
    // unreadable is said as such, never as "not red" (a wrong "not red" cost three red-main lands on Titan)
    expect(p.err).toContain(`--red-main: GitHub's statuses of main could not be read (at ${tu.slice(0, 7)};`)
    expect(p.err).not.toContain('main is not red')
    const v = setup()
    v.change(v.clone, { 'apps/web/src/b.ts': 'y\n' })
    const tv = tip(v)
    v.ok(v.clone, 'config', 'remote.origin.pushurl', join(v.T, 'elsewhere.git')) // fetch here, push elsewhere
    const q = v.gatePush(statuses(v, { [tv]: [['local-ci/check', 'failure']] }), ['--red-main'])
    expect(q.code).toBe(1)
    expect(q.err).toContain("--red-main: GitHub's statuses of main could not be read")
  })

  // timing-ok: moved unchanged from gate-push.test.ts, whose waits the lint had accepted
  it('a gate that fails first spends no jump; a held lease is waited for, never taken', async () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const t = tip(r)
    const env = statuses(r, { [t]: [['local-ci/check', 'failure']] })
    expect(r.gatePush({ ...env, FAIL: '1' }, ['--red-main']).code).toBe(1)
    expect(r.ok(r.clone, 'ls-remote', 'origin', 'refs/locks/red-main/*')).toBe('')
    // held far longer than any gate here takes; the test lets it go itself once the run is seen waiting (no clock decides)
    r.leaseHeld('lemnos', Math.floor(Date.now() / 1000) + 600)
    const child = spawn('bash', ['scripts/gate.sh', '--push', '--red-main'], {
      cwd: r.clone,
      env: { ...r.env, ...env, GATE_PUSH_POLL_S: '1' },
    })
    let err = ''
    child.stderr.on('data', (d) => {
      err += d
    })
    const done = new Promise<number | null>((res) => child.on('exit', (c) => res(c)))
    await vi.waitUntil(() => err.includes('the push lease is held by lemnos') || child.exitCode !== null, {
      // timing-ok: moved unchanged from gate-push.test.ts, whose waits the lint had accepted
      timeout: 40_000,
      interval: 100,
    })
    expect(err).toContain('the push lease is held by lemnos') // waited for, not taken
    expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(t) // nothing pushed while it is held
    r.ok(r.other, 'push', '-q', 'origin', ':refs/locks/push') // lemnos lets it go
    expect(await done, err).toBe(0)
    expect(r.ok(r.clone, 'ls-remote', 'origin', `refs/locks/red-main/cyclops/${t}`)).toContain(t)
  })

  it('two checked claims go by their place in the queue', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const t = tip(r)
    const env = statuses(r, { [t]: [['local-ci/check', 'failure']] })
    claimWaiting(r, 'hestia', Math.floor(Date.now() / 1000) - 600, t) // a checked claim, and it waited longer
    const p = r.gatePush({ ...env, GATE_PUSH_POLL_S: '1', GATE_PUSH_WAIT_S: '3' }, ['--red-main'])
    expect(p.code).toBe(1)
    expect(p.err).toContain('hestia has waited longer')
  })

  it('the hook takes a red claim and a jump marker only in their own forms', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const empty = r.ok(r.clone, 'hash-object', '-t', 'tree', '/dev/null')
    const commit = (msg: string) => r.ok(r.clone, 'commit-tree', empty, '-m', msg)
    const push = (src: string, ref: string) => r.git(r.clone, 'push', '-q', 'origin', `${src}:${ref}`)
    const red = 'a'.repeat(40)
    const mark = `talos red-main\n\nmachine=cyclops\nred=${red}\nfailed=report-ci/linux\nat=1`
    for (const [src, ref] of [
      [commit(mark), `refs/locks/red-main/lemnos/${red}`], // another machine
      [commit(mark), `refs/locks/red-main/cyclops/${'b'.repeat(40)}`], // another red
      [commit(`${mark}\nnote=hi`), `refs/locks/red-main/cyclops/${red}`], // more in it
      [commit(mark.replace('failed=report-ci/linux', 'failed=a b')), `refs/locks/red-main/cyclops/${red}`],
      [commit('talos push wait\n\nmachine=cyclops\nsince=1\nseen=2\npid=3\nred_main=xyz'), 'refs/locks/wait/cyclops'],
    ] as const) {
      const p = push(src, ref)
      expect(p.status, `${ref}`).not.toBe(0) // red-main form
      expect(p.stderr).toContain('refs/locks/ holds only the push lease')
    }
    const okp = push(commit(mark), `refs/locks/red-main/cyclops/${red}`)
    expect(okp.status, okp.stderr).toBe(0)
    expect(
      push(
        commit(`talos push wait\n\nmachine=cyclops\nsince=1\nseen=2\npid=3\nred_main=${red}`),
        'refs/locks/wait/cyclops',
      ).status,
    ).toBe(0)
  })
})
