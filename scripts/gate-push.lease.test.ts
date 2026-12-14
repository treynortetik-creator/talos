// Part of what was gate-push.test.ts (helpers: gate-push-helpers.ts).
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { killGroup } from '../packages/testkit/src/pid-guard.ts'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { gateSum, here, setup, TYPECHECK } from './gate-push-helpers'
import { waitForFile } from './wait-loop.ts'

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

  it('gates with the fast gate by default and says so; --full runs the full gate', () => {
    const r = setup()
    // the fast gate's lists, on main already (a change to them is itself a gate input)
    r.change(r.other, {
      'scripts/gate-fast-keepout.txt': readFileSync(join(here, 'gate-fast-keepout.txt'), 'utf8'),
      'docs/protected-paths.txt': 'apps/bridge/src/keys.ts\n',
    })
    r.ok(r.other, 'push', '-q', 'origin', 'HEAD:main')
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const fast = r.gatePush()
    expect(fast.code, fast.err).toBe(0)
    expect(fast.err).toContain('gate-push: the fast gate where this change allows it')
    expect(fast.err).toContain('gate: fast gate:')
    expect(r.calls().filter((c) => c.startsWith('pnpm exec vitest related'))).toHaveLength(1)
    r.change(r.clone, { 'apps/web/src/c.ts': 'y\n' })
    const full = r.gatePush({}, ['--full'])
    expect(full.code, full.err).toBe(0)
    expect(full.err).toContain('gate-push: the full gate (--full)')
    expect(full.err).not.toContain('gate: fast gate')
    expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(r.ok(r.clone, 'rev-parse', 'HEAD'))
  })

  it('--full reaches the pre-push hook through GATE_FULL (a hook takes no flags); without it the hook is not asked for the full gate', () => {
    const r = setup()
    // the hook, wrapped from outside the repository (a tracked change would be refused): it writes down what it was given
    const hooks = join(r.T, 'hooks')
    mkdirSync(hooks)
    writeFileSync(
      join(hooks, 'pre-push'),
      `#!/bin/sh\necho "GATE_FULL=$GATE_FULL" >> "$CALLS.hook"\nexec bash "${join(r.clone, 'scripts/pre-push.sh')}" "$@"\n`,
      { mode: 0o755 },
    )
    r.ok(r.clone, 'config', 'core.hooksPath', hooks)
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const seen = () => new Set(readFileSync(join(r.T, 'calls.log.hook'), 'utf8').trim().split('\n')) // one line per push the hook saw (the lease's too)
    expect(r.gatePush({ GATE_FULL: '' }).code).toBe(0)
    expect(seen()).toEqual(new Set(['GATE_FULL=']))
    r.change(r.clone, { 'apps/web/src/c.ts': 'y\n' })
    rmSync(join(r.T, 'calls.log.hook'))
    expect(r.gatePush({ GATE_FULL: '' }, ['--full']).code).toBe(0)
    expect(seen()).toEqual(new Set(['GATE_FULL=1']))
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

  it('a race when both sides are words only: rebased, only the cheap checks again, pushed', () => {
    const r = setup()
    r.change(r.clone, { 'docs/mine.md': 'my words\n' })
    const p = r.gatePush({ ON_TYPECHECK: r.otherPushes('docs/news.md') })
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('only typecheck, lint, notices, personal, size, retries and timing run again')
    expect(r.calls().filter((x) => x === TYPECHECK)).toHaveLength(2)
    expect(r.ok(r.origin, 'log', '-2', '--format=%s', 'main').split('\n')).toEqual(['change', 'other'])
  })

  it('a race with words only, when this change runs tests: a rebase-clean pass (no file of this change, no gate input)', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const p = r.gatePush({ ON_TYPECHECK: r.otherPushes('docs/news.md') })
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('rebase-clean pass')
    expect(r.calls().filter((x) => x.startsWith('pnpm exec vitest related'))).toHaveLength(1)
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

  it('nothing to push says so and pushes nothing', () => {
    const r = setup()
    const p = r.gatePush()
    expect(p.code).toBe(0)
    expect(p.err).toContain('nothing to push')
    expect(r.calls()).toEqual([])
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

  it('a lease that ran out is taken over, and let go at the end', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    r.leaseHeld('lemnos', Math.floor(Date.now() / 1000) - 5)
    const p = r.gatePush()
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('ran out: taking it over')
    expect(r.lease()).toBe('')
  })

  it('a slow gate holds no lease: another machine could take it the whole time', async () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const go = join(r.T, 'checked-lease')
    const child = spawn('bash', ['scripts/gate.sh', '--push'], {
      cwd: r.clone,
      env: { ...r.env, ON_TYPECHECK: waitForFile(go), LEASE_PROBE: '1' },
    })
    const exited = new Promise<number | null>((res) => child.on('exit', (c) => res(c)))
    let done = false
    void exited.then(() => {
      done = true
    })
    // timing-ok: moved unchanged from gate-push.test.ts, whose waits the lint had accepted
    await vi.waitUntil(() => r.calls().includes(TYPECHECK), { timeout: 30_000, interval: 100 })
    let held = r.lease() === '' ? 0 : 1
    writeFileSync(go, '')
    while (!done && !r.calls().some((c) => c.startsWith('biome'))) {
      if (r.lease() !== '') held++
      // timing-ok: moved unchanged from gate-push.test.ts, whose waits the lint had accepted
      await new Promise((res) => setTimeout(res, 200))
    }
    expect(held).toBe(0) // not while the type check and the suites ran
    expect(await exited).toBe(0)
    expect(readFileSync(join(r.T, 'calls.log.lease'), 'utf8').trim()).toBe('0')
    expect(r.lease()).toBe('')
  })

  it('Ctrl-C while waiting for the lease leaves nothing behind: no lease, no place in the queue', async () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    r.leaseHeld('lemnos', Math.floor(Date.now() / 1000) + 600)
    const child = spawn('bash', ['scripts/gate.sh', '--push'], {
      cwd: r.clone,
      env: { ...r.env, GATE_PUSH_POLL_S: '1' },
      detached: true,
    })
    const exited = new Promise<number | null>((res) => child.on('exit', (c) => res(c)))
    const queue = () => r.ok(r.clone, 'ls-remote', 'origin', 'refs/locks/wait/*')
    // timing-ok: moved unchanged from gate-push.test.ts, whose waits the lint had accepted
    await vi.waitUntil(() => queue() !== '', { timeout: 30_000, interval: 100 })
    expect(queue()).toContain('refs/locks/wait/cyclops')
    killGroup(child.pid, 'SIGINT')
    await exited
    expect(queue()).toBe('')
    expect(r.ok(r.clone, 'log', '-1', '--format=%B', r.lease().split('\t')[0] as string)).toContain('machine=lemnos')
  })

  // bash can lose a Ctrl-C that comes while the shell itself is in a step of the wait: 5.2 runs the trap in the middle of a
  // $(...)'s parse, the trap fails ("unexpected EOF while looking for matching `)'") and its exit never runs, and the wait polled
  // on for good (a full gate under load). Here a step loses it on purpose, every time: the poll's sleep, with the trap off,
  // is where the Ctrl-C lands (BASH_ENV puts it there). The wait runs no step in the shell itself, so its trap still sees it.
  it('a Ctrl-C that a step of the wait would lose still ends the run: 130, no place in the queue', async () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    r.leaseHeld('lemnos', Math.floor(Date.now() / 1000) + 600)
    const lost = join(r.T, 'lost')
    const bashEnv = join(r.T, 'bash-env')
    writeFileSync(
      bashEnv,
      `sleep() {
  if [ "\${0##*/}" = gate-push.sh ] && [ -n "\${WAIT_SINCE:-}" ] && [ ! -e '${lost}' ]; then
    : >'${lost}'
    local t; t="$(trap -p INT)"
    trap '' INT; kill -INT 0; env sleep 1
    if [ -n "$t" ]; then eval "$t"; else trap - INT; fi
  fi
  env sleep "$@"
}
`,
    )
    const child = spawn('bash', ['scripts/gate.sh', '--push'], {
      cwd: r.clone,
      env: { ...r.env, GATE_PUSH_POLL_S: '1', BASH_ENV: bashEnv },
      detached: true,
    })
    const exited = new Promise<number | null>((res) => child.on('exit', (c) => res(c)))
    const queue = () => r.ok(r.clone, 'ls-remote', 'origin', 'refs/locks/wait/*')
    const code = await Promise.race([
      exited,
      new Promise<string>((res) => setTimeout(() => res('still waiting'), 20_000)),
    ])
    if (code === 'still waiting') killGroup(child.pid, 'SIGKILL')
    expect(existsSync(lost)).toBe(true)
    expect(code).toBe(130)
    expect(queue()).toBe('')
    expect(r.ok(r.clone, 'log', '-1', '--format=%B', r.lease().split('\t')[0] as string)).toContain('machine=lemnos')
  })

  // a stop while the take's push is under way: the put is finished (it may already have landed), so the lease it took is held
  // and the EXIT trap lets it go. Exiting with it unnoted left refs/locks/push held by a dead run until it ran out (10-60 min).
  it('a Ctrl-C while the lease is being taken: 130, and the lease it took is let go, never left held', async () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const mark = join(r.T, 'take-began')
    const child = spawn('bash', ['scripts/gate.sh', '--push'], {
      cwd: r.clone,
      env: { ...r.env, GATE_PUSH_TEST_TAKE_MARK: mark, GATE_PUSH_TEST_TAKE_DELAY_S: '2' },
      detached: true,
    })
    const exited = new Promise<number | null>((res) => child.on('exit', (c) => res(c)))
    await vi.waitUntil(() => existsSync(mark), { timeout: scaled(30_000), interval: 50 })
    killGroup(child.pid, 'SIGINT')
    expect(await exited).toBe(130)
    expect(r.lease()).toBe('')
    expect(r.ok(r.origin, 'rev-parse', 'main')).not.toBe(r.ok(r.clone, 'rev-parse', 'HEAD')) // nothing pushed
  })

  // a look that hangs (a network that does not answer) and does not die of SIGINT (a step can ignore it: a simple command run
  // in the background does, and so may a child that handles it): a Ctrl-C cuts it short at once. Waiting it out made the run
  // last as long as the look did, and a second Ctrl-C did nothing.
  it('a Ctrl-C while a look at the lease hangs ends the run at once: 130, no place in the queue', async () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    r.leaseHeld('lemnos', Math.floor(Date.now() / 1000) + 600)
    const mark = join(r.T, 'look-hangs')
    const bashEnv = join(r.T, 'bash-env')
    writeFileSync(
      bashEnv,
      `git() {
  if [ "\${0##*/}" = gate-push.sh ] && [ "$1" = ls-remote ] && [ "$3" = refs/locks/push ] && [ -n "\${WAIT_SINCE:-}" ]; then
    : >'${mark}'; (trap '' INT; env sleep 60)
  fi
  env git "$@"
}
`,
    )
    const child = spawn('bash', ['scripts/gate.sh', '--push'], {
      cwd: r.clone,
      env: { ...r.env, GATE_PUSH_POLL_S: '1', BASH_ENV: bashEnv },
      detached: true,
    })
    const exited = new Promise<number | null>((res) => child.on('exit', (c) => res(c)))
    await vi.waitUntil(() => existsSync(mark), { timeout: scaled(30_000), interval: 50 })
    killGroup(child.pid, 'SIGINT')
    const code = await Promise.race([
      exited,
      new Promise<string>((res) => setTimeout(() => res('still waiting'), 10_000)),
    ])
    if (code === 'still waiting') killGroup(child.pid, 'SIGKILL')
    expect(code).toBe(130)
    expect(r.ok(r.clone, 'ls-remote', 'origin', 'refs/locks/wait/*')).toBe('')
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

  it('a stamp time with a leading zero is no stamp: the gate runs, the hook does not break', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    writeFileSync(
      join(r.clone, '.git', 'talos-gate.pass'),
      'tree=x\nbase=y\nplan=z\ngate=a\nhook=b\nmode=full\nat=0999999999\n',
    )
    rmSync(join(r.T, 'calls.log'), { force: true })
    const p = r.git(r.clone, 'push', '-q', 'origin', 'HEAD:main')
    expect(p.status, p.stderr).toBe(0)
    expect(p.stderr).not.toMatch(/value too great|unbound variable/)
    expect(readFileSync(join(r.T, 'calls.log'), 'utf8')).toContain(TYPECHECK)
  })

  it('a remote that will not take the lease: a few tries, then the push goes on without one', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    // the remote refuses any update of refs/locks/
    writeFileSync(
      join(r.origin, 'hooks', 'pre-receive'),
      '#!/bin/sh\nwhile read o n ref; do case "$ref" in refs/locks/*) echo no locks >&2; exit 1;; esac; done\n',
      { mode: 0o755 },
    )
    const p = r.gatePush({ GATE_PUSH_POLL_S: '0' })
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('pushing without a lease')
    expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(r.ok(r.clone, 'rev-parse', 'HEAD'))
  })

  const runAsync = (r: ReturnType<typeof setup>, e: Record<string, string>) => {
    const child = spawn('bash', ['scripts/gate.sh', '--push'], { cwd: r.clone, env: { ...r.env, ...e } })
    let err = ''
    child.stderr.on('data', (d) => {
      err += d
    })
    const done = new Promise<number | null>((res) => child.on('exit', (c) => res(c)))
    return { done, err: () => err }
  }
  const leaseOf = (r: ReturnType<typeof setup>) => r.lease().split('\t')[0] ?? ''
  const untilOf = (r: ReturnType<typeof setup>, sha: string) => {
    r.ok(r.clone, 'fetch', '-q', 'origin', 'refs/locks/push')
    return Number(/^until=(\d+)$/m.exec(r.ok(r.clone, 'log', '-1', '--format=%B', sha))?.[1])
  }

  // main moves while the first gate runs: code means the touched set again (without the lease); words only, the cheap
  // checks under the lease, which is when a slow stand-in holds it long enough to watch
  const moving = (r: ReturnType<typeof setup>) => ({ ON_TYPECHECK: r.otherPushes('apps/web/package.json') })
  const wordsMoving = (r: ReturnType<typeof setup>) => ({ ON_TYPECHECK: r.otherPushes('docs/w.md') })

  it('main moving during the gate: the lease is let go, the touched set runs again without it, then pushed', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    rmSync(join(r.T, 'calls.log.lease'), { force: true })
    const p = r.gatePush({ ...moving(r), LEASE_PROBE: '1' })
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('letting the lease go while it runs (requeue 1 of 2)')
    expect(r.calls().filter((c) => c === TYPECHECK)).toHaveLength(2)
    expect(readFileSync(join(r.T, 'calls.log.lease'), 'utf8').trim().split('\n')).toEqual(['0', '0']) // never held while gating
    expect(r.ok(r.origin, 'log', '-2', '--format=%s', 'main').split('\n')).toEqual(['change', 'other'])
    expect(r.lease()).toBe('')
  })

  // scripts/push-latency.ts reads this row: the lock wait, the gate's own run and the re-gates of a push, kept apart
  const pushedRows = (r: ReturnType<typeof setup>) => {
    const f = join(r.T, 'cache/logs/lock-waits.tsv')
    return existsSync(f)
      ? readFileSync(f, 'utf8')
          .split('\n')
          .filter((l) => l.endsWith('\tpushed'))
          .map((l) => l.split('\t'))
      : []
  }

  it('a push writes one pushed row to lock-waits.tsv: its sha, no requeues, the base it gated on, its gate seconds', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const base = r.ok(r.origin, 'rev-parse', 'main')
    const p = r.gatePush()
    expect(p.code, p.err).toBe(0)
    const rows = pushedRows(r)
    expect(rows).toHaveLength(1)
    const row = rows[0] as string[]
    expect(row[1]).toBe('push')
    expect(row[2]).toBe(`pushed ${r.ok(r.origin, 'rev-parse', 'main')} requeues=0 races=0 gate=clone bases=${base}`)
    expect(Number(row[3])).toBeGreaterThanOrEqual(0)
    expect(row.slice(4)).toEqual(['got', 'pushed'])
  })

  it('a requeue is counted, and both the gates bases are in the pushed row', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const first = r.ok(r.origin, 'rev-parse', 'main')
    const p = r.gatePush(moving(r))
    expect(p.code, p.err).toBe(0)
    const row = pushedRows(r)[0] as string[]
    const second = r.ok(r.origin, 'rev-parse', 'main~1')
    expect(row[2]).toBe(
      `pushed ${r.ok(r.origin, 'rev-parse', 'main')} requeues=1 races=0 gate=clone bases=${first},${second}`,
    )
  })

  it('main moving during every gate: after two requeues it stops and says how to hand the work on', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const every = `cd '${r.other}' && git pull -q && echo "$(date +%s%N)" > apps/web/package.json && git add -A && git commit -qm other && git push -q origin HEAD:main`
    const p = r.gatePush({ ON_EVERY_TYPECHECK: every })
    expect(p.code).toBe(1)
    expect(p.err).toContain(
      'this machine gates too slowly for it: hand it on: git push origin HEAD:refs/heads/handoff/',
    )
    expect(r.calls().filter((c) => c === TYPECHECK)).toHaveLength(3) // the first gate and two requeues
    expect(r.lease()).toBe('')
  })

  // timing-ok: moved unchanged from gate-push.test.ts, whose waits the lint had accepted
  it('the lease is renewed while the re-check runs, each renewal moves its end later, and it is let go at the end', async () => {
    const r = setup()
    r.change(r.clone, { 'docs/b.md': 'y\n' }) // words only: the re-check under the lease is the cheap one
    // The re-check under the lease runs until the test has watched the lease renewed twice (WAIT_FOR_MARK), so no clock decides
    // how many renewals there were; the lease is long enough (60 s) that a renewal held up by load cannot let it run out, and
    // the renewer still renews every second.
    const go = join(r.T, 'renewed')
    const run = runAsync(r, {
      ...wordsMoving(r),
      GATE_PUSH_LEASE_S: '60',
      GATE_PUSH_RENEW_EVERY_S: '1',
      WAIT_FOR_MARK: go,
    })
    const seen: string[] = []
    let gaps = 0
    let finished = false
    void run.done.then(() => {
      finished = true
    })
    // timing-ok: moved unchanged from gate-push.test.ts, whose waits the lint had accepted
    await vi.waitUntil(() => leaseOf(r) !== '', { timeout: 30_000, interval: 100 })
    while (!finished) {
      const l = leaseOf(r)
      if (l && !seen.includes(l)) seen.push(l)
      else if (!l && !finished) gaps++
      if (seen.length >= 3) writeFileSync(go, '') // taken, then renewed twice: the re-check may end
      // timing-ok: moved unchanged from gate-push.test.ts, whose waits the lint had accepted
      await new Promise((res) => setTimeout(res, 300))
    }
    expect(await run.done, run.err()).toBe(0)
    expect(seen.length).toBeGreaterThanOrEqual(3) // taken, then renewed more than once
    // each renewal moved the end later: it extends the lease, never just rewrites it. That, every RENEW_EVERY_S whatever the
    // lease's length (the renewer does not wait for half of it to pass), is what keeps a lease alive through a gate longer than it
    // read in origin, which keeps every lease commit pushed to it (the clone fetches only the current one)
    const untils = seen
      .slice(0, 3)
      .map((l) => Number(/^until=(\d+)$/m.exec(r.ok(r.origin, 'log', '-1', '--format=%B', l))?.[1]))
    expect(untils[1]).toBeGreaterThan(untils[0] as number)
    expect(untils[2]).toBeGreaterThan(untils[1] as number)
    expect(gaps).toBeLessThanOrEqual(1) // the only gap is the push and release at the very end
    expect(r.lease()).toBe('')
    // timing-ok: moved unchanged from gate-push.test.ts, whose waits the lint had accepted
    await new Promise((res) => setTimeout(res, 2500)) // no renewer left behind to set it again
    expect(r.lease()).toBe('')
  })

  it('a renewal in flight when the renewer is stopped is still let go: the lease is never left held after the push', async () => {
    const r = setup()
    r.change(r.clone, { 'docs/b.md': 'y\n' }) // words only: the re-check under the lease is the cheap one
    // the re-check under the lease ends only once a renewal has begun (WAIT_FOR_MARK), and that renewal takes 3 s: the
    // renewer is stopped in the middle of it, every time
    const mark = join(r.T, 'put-began')
    // a long lease (60 s): a renewal held up by load cannot let it run out; the renewer still tries every second
    const run = runAsync(r, {
      ...wordsMoving(r),
      GATE_PUSH_LEASE_S: '60',
      GATE_PUSH_RENEW_EVERY_S: '1',
      GATE_PUSH_TEST_PUT_DELAY_S: '3',
      GATE_PUSH_TEST_PUT_MARK: mark,
      WAIT_FOR_MARK: mark,
    })
    expect(await run.done, run.err()).toBe(0)
    expect(r.lease()).toBe('')
    // timing-ok: moved unchanged from gate-push.test.ts, whose waits the lint had accepted
    await new Promise((res) => setTimeout(res, 2500))
    expect(r.lease()).toBe('') // nothing set it again
  })

  // the renewer's TERM trap can be lost like any (a TERM that comes while it is in a $(...)): renewer_stop asks with a stop file
  // too, and waits only so long. Here the renewer loses every TERM once it has renewed (BASH_ENV: its mv turns TERM off);
  // waiting for it hung the run for good, and the lease was renewed on and on.
  // skip: QUARANTINED 2026-12-11, "still running" after 32 s in the 0.1.20 push gate at load ~13, passes alone at load 6; FOLLOWUPS Q-GPL, fixer Lemnos
  it.skip('a renewer that lost its TERM still stops: the push goes, and the lease is let go', async () => {
    const r = setup()
    r.change(r.clone, { 'docs/b.md': 'y\n' }) // words only: the re-check under the lease is the cheap one
    const renewed = join(r.T, 'renewed')
    const bashEnv = join(r.T, 'bash-env')
    writeFileSync(
      bashEnv,
      `mv() {
  env mv "$@" || return
  [ -z "\${IN_RENEWER:-}" ] || { trap '' TERM; : >'${renewed}'; }
}
`,
    )
    const child = spawn('bash', ['scripts/gate.sh', '--push'], {
      cwd: r.clone,
      env: {
        ...r.env,
        ...wordsMoving(r),
        GATE_PUSH_LEASE_S: '60',
        GATE_PUSH_RENEW_EVERY_S: '1',
        WAIT_FOR_MARK: renewed,
        BASH_ENV: bashEnv,
      },
      detached: true,
    })
    const exited = new Promise<number | null>((res) => child.on('exit', (c) => res(c)))
    const code = await Promise.race([
      exited,
      new Promise<string>((res) => setTimeout(() => res('still running'), 30_000)),
    ])
    if (code === 'still running') killGroup(child.pid, 'SIGKILL')
    expect(code).toBe(0)
    expect(r.lease()).toBe('')
  })

  // timing-ok: moved unchanged from gate-push.test.ts, whose waits the lint had accepted
  it('a lease another machine took while the re-gate ran: said so, left alone, and the push still goes', async () => {
    const r = setup()
    r.change(r.clone, { 'docs/b.md': 'y\n' }) // words only: the re-check under the lease is the cheap one
    // the re-check under the lease runs until the test has seen the loss said (WAIT_FOR_MARK): no clock decides whether a
    // renewal came after the takeover; a long lease (60 s) cannot run out under load meanwhile
    const go = join(r.T, 'lost')
    const run = runAsync(r, {
      ...wordsMoving(r),
      GATE_PUSH_LEASE_S: '60',
      GATE_PUSH_RENEW_EVERY_S: '1',
      WAIT_FOR_MARK: go,
    })
    // timing-ok: moved unchanged from gate-push.test.ts, whose waits the lint had accepted
    await vi.waitUntil(() => leaseOf(r) !== '', { timeout: 30_000, interval: 100 })
    // another machine takes it over (its own lease, pushed with no hook)
    const empty = r.ok(r.other, 'hash-object', '-t', 'tree', '/dev/null')
    const theirs = r.ok(
      r.other,
      'commit-tree',
      empty,
      '-m',
      `talos push lease\n\nmachine=lemnos\nuntil=${Math.floor(Date.now() / 1000) + 600}\nuntil_iso=2026-11-12T00:00:00Z\npid=1`,
    )
    r.ok(r.other, 'push', '-q', '--force', 'origin', `${theirs}:refs/locks/push`)
    await vi.waitUntil(() => run.err().includes('the push lease was lost while the gate ran'), {
      // timing-ok: moved unchanged from gate-push.test.ts, whose waits the lint had accepted
      timeout: 30_000,
      interval: 100,
    })
    writeFileSync(go, '')
    expect(await run.done, run.err()).toBe(0)
    expect(run.err()).toContain('the push lease was lost while the gate ran')
    expect(leaseOf(r)).toBe(theirs) // theirs, not deleted by our release
  })

  it("a machine whose last gate was slow asks for a longer lease: twice that gate's time", async () => {
    const r = setup()
    r.change(r.clone, { 'docs/b.md': 'y\n' }) // words only: the re-check under the lease is the cheap one
    writeFileSync(join(r.clone, '.git', 'talos-gate.time'), '900\n')
    const go = join(r.T, 'measured-lease')
    const run = runAsync(r, {
      // The recorded gate time is asserted below. Only the first typecheck needs to take four seconds.
      ON_TYPECHECK: `${r.otherPushes('docs/w.md')} && sleep 4`,
      WAIT_FOR_MARK: go,
    })
    // timing-ok: moved unchanged from gate-push.test.ts, whose waits the lint had accepted
    await vi.waitUntil(() => leaseOf(r) !== '', { timeout: 30_000, interval: 100 })
    const left = untilOf(r, leaseOf(r)) - Math.floor(Date.now() / 1000)
    writeFileSync(go, '')
    expect(left).toBeGreaterThan(1700) // 2 x 900 s, not the 600 s default
    expect(left).toBeLessThanOrEqual(1800)
    expect(await run.done, run.err()).toBe(0)
    expect(Number(readFileSync(join(r.clone, '.git', 'talos-gate.time'), 'utf8'))).toBeGreaterThanOrEqual(4) // this gate's own time
  })

  // another machine's place in the queue: its wait ref, as gate-push.sh writes it
  const waiting = (
    r: ReturnType<typeof setup>,
    machine: string,
    since: number,
    seen = Math.floor(Date.now() / 1000),
  ) => {
    const empty = r.ok(r.other, 'hash-object', '-t', 'tree', '/dev/null')
    const sha = r.ok(
      r.other,
      'commit-tree',
      empty,
      '-m',
      `talos push wait\n\nmachine=${machine}\nsince=${since}\nseen=${seen}\npid=1`,
    )
    r.ok(r.other, 'push', '-q', '--force', 'origin', `${sha}:refs/locks/wait/${machine}`)
  }

  // timing-ok: moved unchanged from gate-push.test.ts, whose waits the lint had accepted
  it('a machine that let the lease go to gate again keeps its place in the queue', async () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    // held far longer than any gate here takes: the test, not a clock, decides when it frees
    r.leaseHeld('lemnos', Math.floor(Date.now() / 1000) + 600)
    const run = runAsync(r, { ...moving(r), GATE_PUSH_POLL_S: '1', GATE_PUSH_WAIT_S: '120' })
    // this machine queues behind lemnos first
    // timing-ok: moved unchanged from gate-push.test.ts, whose waits the lint had accepted
    await vi.waitUntil(() => run.err().includes('the push lease is held by lemnos'), { timeout: 40_000, interval: 100 })
    const joined = Math.floor(Date.now() / 1000)
    waiting(r, 'hestia', joined)
    // A fresh queue entry would be strictly later than hestia's, even at the lease clock's one-second resolution.
    // timing-ok: waits for the one-second lease clock to tick past hestia's join
    await vi.waitUntil(() => Math.floor(Date.now() / 1000) > joined, { timeout: scaled(5000) })
    r.ok(r.other, 'push', '-q', 'origin', ':refs/locks/push') // lemnos lets it go
    expect(await run.done, run.err()).toBe(0)
    expect(run.err()).toContain('requeue 1 of 2')
    expect(run.err()).not.toContain('hestia has waited longer') // it kept the place it had before hestia came
  })

  // timing-ok: moved unchanged from gate-push.test.ts, whose waits the lint had accepted
  it('first come, first served: a free lease waits for the machine that has waited longer, then is taken', async () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const now = Math.floor(Date.now() / 1000)
    waiting(r, 'hestia', now - 600) // waiting for ten minutes, and still there
    const run = runAsync(r, { GATE_PUSH_POLL_S: '1' })
    // timing-ok: moved unchanged from gate-push.test.ts, whose waits the lint had accepted
    await vi.waitUntil(() => run.err().includes('hestia has waited longer'), { timeout: 30_000, interval: 100 })
    const before = r.ok(r.origin, 'rev-parse', 'main')
    // timing-ok: moved unchanged from gate-push.test.ts, whose waits the lint had accepted
    await new Promise((res) => setTimeout(res, 1500))
    expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(before) // still letting hestia go first
    expect(r.ok(r.clone, 'ls-remote', 'origin', 'refs/locks/wait/*')).toContain('refs/locks/wait/cyclops') // queued
    r.ok(r.other, 'push', '-q', 'origin', ':refs/locks/wait/hestia') // hestia got its turn and left the queue
    expect(await run.done, run.err()).toBe(0)
    expect(r.ok(r.clone, 'ls-remote', 'origin', 'refs/locks/wait/*')).toBe('') // its own place is gone too
    expect(r.lease()).toBe('')
  })

  it('a waiter that stopped saying it is there, or came later, does not hold anyone up', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const now = Math.floor(Date.now() / 1000)
    waiting(r, 'hestia', now - 3600, now - 600) // last seen ten minutes ago: gone
    waiting(r, 'titan', now + 60) // began after this machine
    const p = r.gatePush({ GATE_PUSH_POLL_S: '1' })
    expect(p.code, p.err).toBe(0)
    expect(p.err).not.toContain('waited longer')
  })

  it('the hook takes a wait ref only in its own form, under its own machine name', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const empty = r.ok(r.clone, 'hash-object', '-t', 'tree', '/dev/null')
    const commit = (msg: string) => r.ok(r.clone, 'commit-tree', empty, '-m', msg)
    const good = 'talos push wait\n\nmachine=cyclops\nsince=1\nseen=2\npid=3'
    const push = (src: string, ref: string) => r.git(r.clone, 'push', '-q', 'origin', `${src}:${ref}`)
    for (const [src, ref] of [
      [commit(good), 'refs/locks/wait/lemnos'], // another machine's name
      [commit(`${good}\nnote=hi`), 'refs/locks/wait/cyclops'], // more in the message
      [commit(good.replace('since=1', 'since=x')), 'refs/locks/wait/cyclops'],
      ['HEAD', 'refs/locks/wait/cyclops'], // code
    ] as const) {
      const p = push(src, ref)
      expect(p.status, `${ref} ${src}`).not.toBe(0)
      expect(p.stderr).toContain('refs/locks/ holds only the push lease')
    }
    const p = push(commit(good), 'refs/locks/wait/cyclops') // last: a ref already there would be a non-fast-forward
    expect(p.status, p.stderr).toBe(0)
  })
})
