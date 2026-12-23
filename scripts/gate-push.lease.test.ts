// Part of what was gate-push.test.ts (helpers: gate-push-helpers.ts).
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { gateSum, setup, TYPECHECK } from './gate-push-helpers'

describe('gate.sh --push', () => {
  it('runs the gate once and pushes: the hook trusts the stamp for that tree, and the lease is let go', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const p = r.gatePush()
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('gate-push: pushed')
    expect(p.err).toContain('the gate passed on this tree')
    expect(r.calls().filter((c) => c === TYPECHECK)).toHaveLength(1)
    expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(r.ok(r.clone, 'rev-parse', 'HEAD'))
    expect(r.lease()).toBe('')
  })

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

  it('a change only to scripts/gate/plan.sh: a stamp that covers gate.sh alone no longer counts, a plain push runs the gate', () => {
    const r = setup()
    // the gate's own planning moved: a file under scripts/gate/ only, gate.sh and the hook untouched
    const plan = join(r.clone, 'scripts/gate/plan.sh')
    r.change(r.clone, { 'scripts/gate/plan.sh': `${readFileSync(plan, 'utf8')}# a later edit\n` })
    const base = r.ok(r.clone, 'rev-parse', 'origin/main')
    const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
    const planned = spawnSync('bash', ['scripts/gate.sh', '--plan', '--base', base], {
      cwd: r.clone,
      env: r.env,
      encoding: 'utf8',
    }).stdout.replace(/\n+$/, '')
    // right in every field, and fresh; its gate value is what a pass from before this edit carries (gate.sh's own hash)
    writeFileSync(
      join(r.clone, '.git', 'talos-gate.pass'),
      [
        `tree=${r.ok(r.clone, 'rev-parse', 'HEAD^{tree}')}`,
        `base=${base}`,
        `plan=${sha(planned)}`,
        `gate=${sha(readFileSync(join(r.clone, 'scripts/gate.sh')))}`,
        `hook=${sha(readFileSync(join(r.clone, 'scripts/pre-push.sh')))}`,
        'mode=full',
        `at=${Math.floor(Date.now() / 1000)}`,
        '',
      ].join('\n'),
    )
    rmSync(join(r.T, 'calls.log'), { force: true })
    const p = r.git(r.clone, 'push', '-q', 'origin', 'HEAD:main')
    expect(p.stderr).not.toContain('the gate passed on this tree')
    expect(readFileSync(join(r.T, 'calls.log'), 'utf8')).toContain(TYPECHECK)
  })

  it('a race with a commit to a gate input (a package.json): the whole touched set again', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const p = r.gatePush({ ON_TYPECHECK: r.otherPushes('apps/web/package.json') })
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('need the touched set again: letting the lease go while it runs')
    expect(r.calls().filter((x) => x.startsWith('pnpm exec vitest related'))).toHaveLength(2)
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

  it('a stamp right in every field but its time (from the future, or too old) is not trusted', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const base = r.ok(r.clone, 'rev-parse', 'origin/main')
    const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
    const plan = spawnSync('bash', ['scripts/gate.sh', '--plan', '--base', base], {
      cwd: r.clone,
      env: r.env,
      encoding: 'utf8',
    }).stdout.replace(/\n+$/, '')
    const stamp = (at: number) =>
      writeFileSync(
        join(r.clone, '.git', 'talos-gate.pass'),
        [
          `tree=${r.ok(r.clone, 'rev-parse', 'HEAD^{tree}')}`,
          `base=${base}`,
          `plan=${sha(plan)}`,
          `gate=${gateSum(r.clone)}`,
          `hook=${sha(readFileSync(join(r.clone, 'scripts/pre-push.sh')))}`,
          'mode=full',
          `at=${at}`,
          '',
        ].join('\n'),
      )
    const push = () => {
      rmSync(join(r.T, 'calls.log'), { force: true })
      return r.git(r.clone, 'push', '-q', 'origin', 'HEAD:main')
    }
    const now = Math.floor(Date.now() / 1000)
    // the control: right in every field, now, is trusted
    stamp(now)
    r.ok(r.clone, 'push', '-q', '--dry-run', 'origin', 'HEAD:main') // the hook does not run on a dry run
    for (const at of [now + 3600, now - 1900]) {
      stamp(at)
      const p = push()
      expect(p.stderr, String(at)).not.toContain('the gate passed on this tree')
      expect(readFileSync(join(r.T, 'calls.log'), 'utf8')).toContain(TYPECHECK)
      r.ok(r.origin, 'update-ref', 'refs/heads/main', base) // as it was, for the next try
    }
    stamp(now)
    expect(push().stderr).toContain('the gate passed on this tree')
  })

  it('a rebase that conflicts stops at once, and nothing is pushed', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/a.ts': 'mine\n' })
    r.change(r.other, { 'apps/web/src/a.ts': 'theirs\n' })
    r.ok(r.other, 'push', '-q', 'origin', 'HEAD:main')
    const p = r.gatePush()
    expect(p.code).toBe(1)
    expect(p.err).toContain('the rebase onto origin/main failed')
    expect(r.ok(r.origin, 'log', '-1', '--format=%s', 'main')).toBe('change') // the other machine's, not mine
    expect(r.lease()).toBe('')
  })
})

describe('the push lease', () => {
  it("another machine's lease that has not run out is waited on, then refused, naming who holds it", () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const before = r.ok(r.origin, 'rev-parse', 'main')
    r.leaseHeld('lemnos', Math.floor(Date.now() / 1000) + 600)
    const p = r.gatePush({ GATE_PUSH_WAIT_S: '0' })
    expect(p.code).toBe(1)
    expect(p.err).toContain('the push lease is held by lemnos')
    expect(r.calls()).toContain(TYPECHECK) // the gate ran first, with no lease
    expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(before) // nothing pushed without the lease
    expect(r.lease()).not.toBe('') // theirs, untouched
    expect(r.ok(r.clone, 'ls-remote', 'origin', 'refs/locks/wait/*')).toBe('') // its place in the queue went with it
  })

  it('refs/locks/ takes only the lease: code, a lease-shaped commit with more in its message, or another name, are refused', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const refused = (src: string, ref = 'refs/locks/push') => {
      const p = r.git(r.clone, 'push', '-q', 'origin', `${src}:${ref}`)
      expect(p.status, ref).not.toBe(0)
      expect(p.stderr).toContain('refs/locks/ holds only the push lease')
    }
    refused('HEAD')
    const empty = r.ok(r.clone, 'hash-object', '-t', 'tree', '/dev/null')
    const lease = (msg: string) => r.ok(r.clone, 'commit-tree', empty, '-m', msg)
    const good = 'talos push lease\n\nmachine=cyclops\nuntil=1\nuntil_iso=1970-01-01T00:00:01Z\npid=1'
    refused(lease(`${good}\nnote=write to ${['jo.smith', '@', 'gmail.com'].join('')}`))
    refused(lease(good), 'refs/locks/other')
    const p = r.git(r.clone, 'push', '-q', 'origin', `${lease(good)}:refs/locks/push`)
    expect(p.status, p.stderr).toBe(0)
  })

  it('the machine name is a fleet name only: unset, a host-like name or anything else stops at once, naming none', () => {
    for (const bad of ['', "Alex's Mac", 'Someones-Air', 'cyclops lemnos']) {
      const r = setup()
      r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
      const main = r.ok(r.clone, 'ls-remote', 'origin', 'refs/heads/main')
      const p = r.gatePush({ TALOS_MACHINE: bad })
      expect(p.code, bad).toBe(1)
      expect(p.err, bad).toContain('set TALOS_MACHINE to this machine')
      if (bad && bad !== 'cyclops lemnos') expect(p.err, bad).not.toContain(bad) // a host name is never repeated
      // nothing reached origin: no lease, no place in the queue (the ref that carries the name), main unmoved
      expect(r.ok(r.clone, 'ls-remote', 'origin', 'refs/locks/*'), bad).toBe('')
      expect(r.ok(r.clone, 'ls-remote', 'origin', 'refs/heads/main'), bad).toBe(main)
      expect(r.calls(), bad).toEqual([]) // and the gate never ran
    }
  })
})
