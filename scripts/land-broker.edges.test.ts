// Part of what was land-broker.test.ts (helpers: land-broker-helpers.ts).
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BROKER, dirs, fixture, T0, touchLine, waitForFile } from './land-broker-helpers'
import { FAKE } from './personal-watch-fixture'
import { spaceFreeTmp } from './space-free-tmp.ts'

describe('land-broker.sh: the pinned checkout', () => {
  it('runs every helper from a checkout of origin/main that is reset each pass: an edit in the session checkout, or in the pin, is not used', () => {
    const f = fixture()
    // the folder a session edits: a helper that refuses everything
    writeFileSync(join(f.repo, 'scripts/verified-trailer.sh'), '#!/bin/bash\nexit 1\n')
    f.ready('p1', { 'apps/web/src/b.ts': 'b\n' }, { when: T0 })
    let r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.results().map((x) => x.verdict)).toEqual(['LANDED'])
    const pin = f.p('wt/broker-pin')
    expect(f.ok(pin, 'merge-base', '--is-ancestor', 'HEAD', f.mainSha())).toBe('') // a checkout of origin's main (at the start of the pass)
    // the pin scribbled on: a changed helper, an extra file, an ignored file: all gone at the next pass
    writeFileSync(join(pin, 'scripts/verified-trailer.sh'), '#!/bin/bash\nexit 1\n')
    writeFileSync(join(pin, 'scripts/extra.sh'), 'x\n')
    writeFileSync(join(pin, 'scripts/personal-denylist.txt'), 'rule\n')
    f.ready('p2', { 'apps/web/src/c.ts': 'c\n' }, { when: T0 + 1 })
    r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.results().map((x) => x.verdict)).toEqual(['LANDED', 'LANDED'])
    expect(existsSync(join(pin, 'scripts/extra.sh'))).toBe(false)
    expect(existsSync(join(pin, 'scripts/personal-denylist.txt'))).toBe(false)
    expect(f.ok(pin, 'status', '--porcelain', '--ignored')).toBe('')
  })

  it('a pin that cannot be made or is not this repository means the pass does nothing (never the session checkout)', () => {
    const f = fixture()
    const before = f.mainSha()
    f.ready('p4', { 'apps/web/src/b.ts': 'b\n' })
    mkdirSync(f.p('wt/broker-pin'), { recursive: true }) // a folder that is not a checkout of this repository
    const r = f.run()
    expect(r.code).toBe(1)
    expect(f.results()).toEqual([])
    expect(f.gateRuns()).toEqual([])
    expect(f.mainSha()).toBe(before)
    expect(readFileSync(f.p('state/last-pass'), 'utf8')).toContain('not a checkout of this repository')
    expect(f.brokerLog()).toContain('nothing runs')
  })
})

describe('land-broker.sh: the seatbelt for the test steps', () => {
  it('LAND_BROKER_SEATBELT=1: sets GATE_TEST_WRAP for the gate (the wrapper from the pinned checkout), with the real home and the private list', () => {
    const f = fixture()
    delete f.env.LAND_BROKER_TEST_WRAP // the default wrapper
    f.env.LAND_BROKER_SEATBELT = '1'
    // sandbox-exec exists on macOS only, and without it the wrapper refuses the pre-land step (exit 71). Elsewhere a stand-in takes
    // its place: it drops the -D and -f words, marks that it ran and runs the command, so the wrapper and the gate's env are real
    const standIn = process.platform !== 'darwin'
    if (standIn) {
      const sbx = f.p('sandbox-exec')
      writeFileSync(
        sbx,
        '#!/bin/bash\nwhile [ $# -gt 0 ]; do case "$1" in -D) echo "$2" >> "$STUB_CTL/sandbox-defs"; shift 2 ;; -f) shift 2 ;; *) break ;; esac; done\necho ran > "$STUB_CTL/sandbox-ran"\nexec "$@"\n',
        { mode: 0o755 },
      )
      f.env.BROKER_SANDBOX_EXEC = sbx
      f.env.LAND_BROKER_KEEP_ENV = 'STUB_CTL BROKER_SANDBOX_EXEC'
    }
    f.ready('w1', { 'apps/web/src/b.ts': 'b\n' })
    const r = f.run(['run', '--once'], { LAND_BROKER_PRE_CMD: `echo ran > '${f.ctl}/pre-ran'` })
    expect(r.code, r.err).toBe(0)
    expect(f.results().map((x) => `${x.verdict} ${x.text}`)[0]).toMatch(/^LANDED /)
    const genv = readFileSync(join(f.ctl, 'gate-env'), 'utf8')
    expect(genv).toContain(`GATE_TEST_WRAP=bash ${f.p('wt/broker-pin/scripts/gate/broker-test-wrap.sh')}`)
    expect(genv).toContain(`BROKER_REAL_HOME=${f.env.HOME}`)
    expect(genv).toContain(`BROKER_PRIVATE_LIST=${f.p('list.txt')}`)
    expect(f.results().map((x) => x.verdict)).toEqual(['LANDED'])
    // the pre-land checks ran through the seatbelt (on macOS a real one: a throwaway HOME inside; elsewhere through the stand-in)
    expect(existsSync(join(f.ctl, 'pre-ran'))).toBe(true)
    if (standIn) {
      expect(existsSync(join(f.ctl, 'sandbox-ran'))).toBe(true)
      // the wrapper hands the sandbox the real home and the private list (the stand-in records each -D word it was given)
      const defs = readFileSync(join(f.ctl, 'sandbox-defs'), 'utf8').split('\n')
      expect(defs).toContain(`REAL_HOME=${f.env.HOME}`)
      expect(defs).toContain(`PRIVATE_LIST=${f.p('list.txt')}`)
    }
  })

  // skip: the real seatbelt (sandbox-exec) exists on macOS only
  it.skipIf(process.platform !== 'darwin')("the pre-land checks run with a throwaway HOME, not the owner's", () => {
    const f = fixture()
    delete f.env.LAND_BROKER_TEST_WRAP
    f.env.LAND_BROKER_SEATBELT = '1'
    f.ready('w3', { 'apps/web/src/b.ts': 'b\n' })
    f.run(['run', '--once'], { LAND_BROKER_PRE_CMD: `echo "$HOME" > '${f.ctl}/pre-home'` })
    const home = readFileSync(join(f.ctl, 'pre-home'), 'utf8').trim()
    expect(home).toMatch(/broker-home\./)
    expect(home).not.toBe(f.env.HOME)
    expect(f.results().map((x) => x.verdict)).toEqual(['LANDED'])
  })
})

describe('land-broker.sh: what a ref cannot change about how it is landed', () => {
  it('1. the gate and gate-push run from the pinned checkout: a ref that replaces scripts/gate.sh and scripts/gate-push.sh is landed by the pinned ones', () => {
    const f = fixture()
    const mark = join(f.ctl, 'ref-code-ran')
    f.ready('evil', {
      'scripts/gate.sh': `#!/bin/bash\n${touchLine(mark)}\nexit 0\n`,
      'scripts/gate-push.sh': `#!/bin/bash\n${touchLine(mark)}\nexit 0\n`,
      'scripts/gate/plan.sh': `${touchLine(mark)}\n`,
    })
    const r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(existsSync(mark)).toBe(false)
    expect(f.results().map((x) => x.verdict)).toEqual(['LANDED'])
    expect(f.gateRuns()).toHaveLength(1) // the pinned stand-in gate ran, on the ref's tree
    expect(f.mainSubjects()[0]).toBe('change evil')
    // the tree under test was the ref's: the stand-in recorded where it ran
    expect(readFileSync(join(f.ctl, 'gate-env'), 'utf8')).toContain('PWD=')
    expect(readFileSync(join(f.ctl, 'gate-env'), 'utf8')).toContain('broker-evil')
  })

  it("2. no git hook runs: a ref's own .githooks/pre-push is not run by any push of the broker or the gate", () => {
    const f = fixture()
    const mark = join(f.ctl, 'hook-ran')
    f.ok(f.repo, 'config', 'core.hooksPath', '.githooks') // what a checkout of the real repository has
    f.ready('hooky', { '.githooks/pre-push': `#!/bin/sh\n${touchLine(mark)}\nexit 0\n` })
    // the fixture's own push of the stamp ran this hook (the machine's checkout holds the ref's file): only what the broker runs counts
    rmSync(mark, { force: true })
    const r = f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.results().map((x) => `${x.verdict} ${x.text}`)).toEqual([expect.stringMatching(/^LANDED/)])
    expect(existsSync(mark)).toBe(false)
    // control: the same hook does run for a push made without the broker's environment
    const wt = f.p('control')
    f.ok(f.repo, 'worktree', 'add', '-q', '--detach', wt, 'origin/main')
    f.put(wt, 'x.txt', 'x\n')
    f.ok(wt, 'add', '-A')
    f.commitAt(wt, 'control\n\nVerified: none - fixture', T0)
    f.git(wt, 'push', 'origin', 'HEAD:refs/heads/control-branch')
    expect(existsSync(mark)).toBe(true)
  })

  it("3. the dependency step runs with --ignore-scripts (a ref's install scripts are its code)", () => {
    const f = fixture()
    const bin = f.p('shim-pnpm')
    mkdirSync(bin)
    writeFileSync(join(bin, 'pnpm'), `#!/bin/sh\necho "$@" > "$STUB_CTL/pnpm.args"\n`, { mode: 0o755 })
    f.env.LAND_BROKER_PATH = `${bin}:${f.env.LAND_BROKER_PATH}`
    f.env.LAND_BROKER_PREPARE = '' // the default step
    f.ready('inst', { 'apps/web/src/b.ts': 'b\n' })
    f.run()
    const args = readFileSync(join(f.ctl, 'pnpm.args'), 'utf8')
    expect(args).toContain('install')
    expect(args).toContain('--frozen-lockfile')
    expect(args).toContain('--ignore-scripts')
    expect(f.results().map((x) => x.verdict)).toEqual(['LANDED'])
  })

  it('6. the private list is not in the worktree for any test, install or gate step: it is removed right after the stamp (and when the stamp is refused)', () => {
    const f = fixture()
    f.ready('listy', { 'apps/web/src/b.ts': 'b\n' })
    writeFileSync(
      join(f.ctl, 'during'),
      `[ -e scripts/personal-denylist.txt ] && echo present > '${f.ctl}/list-in-gate'; true`,
    )
    const r = f.run(['run', '--once'], {
      LAND_BROKER_PRE_CMD: `[ -e scripts/personal-denylist.txt ] && echo present > '${f.ctl}/list-in-pre'; true`,
      LAND_BROKER_PREPARE: `[ -e scripts/personal-denylist.txt ] && echo present > '${f.ctl}/list-in-prep'; true`,
    })
    expect(r.code, r.err).toBe(0)
    expect(f.results().map((x) => x.verdict)).toEqual(['LANDED']) // the stamp did use it
    expect(f.ok(f.origin, 'for-each-ref', 'refs/personal-ok/')).not.toBe('')
    for (const n of ['list-in-gate', 'list-in-pre', 'list-in-prep']) expect(existsSync(join(f.ctl, n)), n).toBe(false)
    // a hit: the stamp is refused, and the copy is gone then too (the worktree is dropped, but check the order of events in the log)
    const g = fixture()
    g.ready('hit', { 'src/notes.txt': `two ${FAKE} three\n` })
    g.run()
    expect(g.results().map((x) => x.verdict)).toEqual(['REFUSED'])
    expect(g.wtLeft()).toEqual([])
  })

  it('7. a worktree is swept by a path built from its validated name: a state file that names another folder deletes nothing', () => {
    const f = fixture()
    const victim = f.p('victim')
    mkdirSync(victim)
    writeFileSync(join(victim, 'precious.txt'), 'keep\n')
    mkdirSync(f.p('state/made'), { recursive: true })
    writeFileSync(f.p('state/made/victim'), `${f.p('wt')}/../victim\n`) // a path that climbs out of the root
    writeFileSync(f.p('state/made/other'), `${victim}\n`) // a path outside the root
    writeFileSync(f.p('state/made/bad name;x'), `${victim}\n`)
    f.run() // an empty queue still sweeps first
    expect(existsSync(join(victim, 'precious.txt'))).toBe(true)
  })

  it('7b. a leftover worktree of a killed pass is removed from the rebuilt path; a worktree root with a dot segment or a double slash sweeps nothing', async () => {
    const f = fixture()
    f.ready('killed2', { 'apps/web/src/b.ts': 'b\n' })
    writeFileSync(join(f.ctl, 'during'), `touch '${f.ctl}/in-gate'; sleep 30`)
    const first = spawn('bash', [BROKER, 'run', '--once'], { cwd: f.T, env: f.env, stdio: 'ignore', detached: true })
    const closed = new Promise((res) => first.on('close', res))
    await waitForFile(join(f.ctl, 'in-gate'))
    spawnSync('pkill', ['-KILL', '-g', String(first.pid)])
    await closed
    expect(f.wtLeft()).toEqual(['broker-killed2'])
    rmSync(join(f.ctl, 'during'), { force: true })
    // a root that spells the same folder with a double slash: the sweep refuses to guess, the leftover stays
    const odd = f.p('wt').replace(/\/wt$/, '//wt')
    const r = f.run(['run', '--once'], { LAND_BROKER_WT_ROOT: odd })
    expect(r.code, r.err).toBe(0)
    expect(f.brokerLog()).toContain('dot segment or a double slash')
    expect(f.wtLeft()).toEqual(['broker-killed2'])
    // the normal root clears it and lands the ref
    f.run()
    expect(f.wtLeft()).toEqual([])
    expect(f.results().at(-1)?.verdict).toBe('LANDED')
  })
})

describe('land-broker.sh: tools a ref could plant or configure', () => {
  it("the default install step ignores the ref's .pnpmfile.cjs (and its install scripts): a pnpmfile in the ref does not run", () => {
    const which = spawnSync('sh', ['-c', 'command -v pnpm'], { encoding: 'utf8' }).stdout.trim()
    if (!which) return // skip: no pnpm on this machine (the flags are also asserted from the broker's own source below)
    const src = readFileSync(BROKER, 'utf8')
    const step = /^PREPARE_DEFAULT='([^']*)'/m.exec(src)?.[1] ?? ''
    expect(step).toContain('--ignore-pnpmfile')
    expect(step).toContain('--config.global-pnpmfile=')
    expect(step).toContain('--ignore-scripts')
    const project = (name: string) => {
      const d = mkdtempSync(join(spaceFreeTmp(), `pnpmfile-${name}-`))
      dirs.push(d)
      writeFileSync(join(d, 'package.json'), '{"name":"x","version":"1.0.0","private":true}\n')
      writeFileSync(join(d, 'pnpm-workspace.yaml'), 'packages: []\n')
      writeFileSync(
        join(d, '.pnpmfile.cjs'),
        `require('fs').writeFileSync(${JSON.stringify(join(d, 'pnpmfile-ran'))}, 'ran')\nmodule.exports = {}\n`,
      )
      const env = {
        PATH: process.env.PATH ?? '',
        HOME: d,
        PNPM: which,
        npm_config_update_notifier: 'false',
        COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
      }
      const lock = spawnSync('pnpm', ['install', '--lockfile-only', '--ignore-pnpmfile'], {
        cwd: d,
        env,
        encoding: 'utf8',
      })
      return { d, env, lockOk: lock.status === 0 }
    }
    const a = project('a')
    if (!a.lockOk) return // skip: this pnpm could not make a lockfile offline here
    rmSync(join(a.d, 'pnpmfile-ran'), { force: true })
    const r = spawnSync('bash', ['-c', step], { cwd: a.d, env: a.env, encoding: 'utf8' })
    expect(r.status, r.stderr).toBe(0)
    expect(existsSync(join(a.d, 'pnpmfile-ran'))).toBe(false)
    // control: without the flag the same pnpmfile does run (so the check above can fail)
    const b = project('b')
    const c = spawnSync('bash', ['-c', 'pnpm install --frozen-lockfile --prefer-offline --ignore-scripts'], {
      cwd: b.d,
      env: b.env,
      encoding: 'utf8',
    })
    expect(c.status, c.stderr).toBe(0)
    expect(existsSync(join(b.d, 'pnpmfile-ran'))).toBe(true)
  })
})
