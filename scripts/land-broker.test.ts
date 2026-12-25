// scripts/land-broker.sh: what is approved, stamped, scanned and green lands on main, oldest first; everything else is refused, and nothing in a
// branch decides how it is landed. The real broker, gate-push and personal checks on a temp origin; the gate itself is a stand-in.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DAY, execSyncIn, fixture, MAC_HOME, T0, touchLine } from './land-broker-helpers'
import { FAKE } from './personal-watch-fixture'

type F = ReturnType<typeof fixture>
const last = (f: F) => f.results().at(-1)
const verdicts = (f: F) => Object.fromEntries(f.results().map((x) => [x.id, `${x.verdict} ${x.text}`]))

describe.concurrent('land-broker.sh', () => {
  it('lands two finished branches oldest first, the second on top of the first, and cleans up after itself', async () => {
    const f = fixture()
    f.ready('newer', { 'apps/web/src/b.ts': 'b\n' }, { when: T0 + DAY })
    f.ready('older', { 'apps/web/src/c.ts': 'c\n' }, { when: T0 })
    const r = await f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.mainSubjects().slice(0, 3)).toEqual(['change newer', 'change older', 'base'])
    expect(f.results().map((x) => `${x.id} ${x.verdict}`)).toEqual(['cyclops/older LANDED', 'cyclops/newer LANDED'])
    expect(last(f)?.text.startsWith(f.mainSha().slice(0, 12))).toBe(true)
    expect(f.gateRuns()).toHaveLength(2)
    expect(f.postLines().every((l) => l.startsWith('LANDED|1|'))).toBe(true) // silent one-liners
    expect([f.readyRefs(), f.wtLeft(), f.lease()]).toEqual([[], [], ''])
  })

  it('a branch waits for an approval of exactly its tip, in a file only the owner can write', async () => {
    const f = fixture()
    const before = f.mainSha()
    const tip = f.ready('gi', { 'scripts/new-helper.sh': 'echo hi\n' }, { approve: false })
    const waits = async (why: string) => {
      const r = await f.run()
      expect(r.code, r.err).toBe(0)
      expect(last(f)).toMatchObject({ verdict: 'WAITING', text: expect.stringContaining(why) })
      expect(f.mainSha()).toBe(before)
    }
    await waits('waiting for approval: file cyclops__gi')
    f.approve('lemnos', 'gi', tip) // the same name on another machine
    await waits('waiting for approval: file cyclops__gi')
    const file = f.approve('cyclops', 'gi', before)
    await waits('is for another tip')
    for (const bad of [`${tip} ${before} and more\n`, `${tip} ${before}\nsecond line\n`, `${tip}\n`]) {
      f.approve('cyclops', 'gi', tip, before, bad)
      await f.run()
      expect(f.mainSha(), bad).toBe(before)
    }
    f.approve('cyclops', 'gi', tip)
    chmodSync(file, 0o666)
    await waits('is not safe to read')
    rmSync(file)
    writeFileSync(f.p('elsewhere'), `${tip} ${before}\n`, { mode: 0o600 })
    symlinkSync(f.p('elsewhere'), file)
    await waits('is not safe to read')
    rmSync(file)
    f.approve('cyclops', 'gi', tip)
    chmodSync(f.p('approve'), 0o777)
    await waits('approval folder is not safe')
    chmodSync(f.p('approve'), 0o700)
    // main gained a gate input since the read: what was approved is not what would run
    execSyncIn(f.other, f.otherPushesToMain('scripts/new-gate-input.sh'))
    await f.run()
    expect(last(f)?.text).toContain('main changed a gate input since the read')
    expect(f.gateRuns()).toEqual([])
    f.approve('cyclops', 'gi', tip)
    await f.run()
    expect(last(f)?.verdict).toBe('LANDED')
    expect(f.gateRuns()).toEqual([expect.not.stringContaining('--fast')]) // it changes a gate input: the full gate
  })

  it("a branch needs a checks-only stamp of its own tip by main's gate, and a stamp is not a pass: a red gate still refuses it, once", async () => {
    const f = fixture()
    const before = f.mainSha()
    const tip = f.ready('stamped', { 'apps/web/src/b.ts': 'b\n' }, { stamp: 'none' })
    await f.run()
    expect(last(f)).toMatchObject({
      verdict: 'REFUSED',
      text: `no checks-only stamp for ${tip.slice(0, 7)}: run scripts/gate.sh --checks-only and push again`,
    })
    for (const [kind, why] of [
      ['other-tip', 'the ref is not a stamp tag of this tip'],
      ['old-gate', 'the stamp is from another gate version'],
    ] as const) {
      f.stamp(tip, kind)
      await f.run()
      expect(f.brokerLog()).toContain(why)
    }
    expect(f.gateRuns()).toEqual([])
    f.stamp(tip, 'good')
    writeFileSync(join(f.ctl, 'fail'), 'noise\n FAIL  |scripts| scripts/x.test.ts > the broken thing\n')
    await f.run()
    expect(last(f)).toMatchObject({ verdict: 'REFUSED', text: expect.stringContaining('the broken thing') })
    rmSync(join(f.ctl, 'fail'))
    await f.run()
    expect(f.gateRuns()).toHaveLength(1) // the same tip is never tried again
    expect(f.mainSha()).toBe(before)
    f.ready('stamped', { 'apps/web/src/b.ts': 'fixed\n' }, { when: T0 + 9 })
    await f.run()
    expect(last(f)?.verdict).toBe('LANDED')
  })

  it('without the private list, or with an empty one, nothing lands: the scan cannot run', async () => {
    const f = fixture()
    const before = f.mainSha()
    f.ready('nolist', { 'apps/web/src/b.ts': 'b\n' })
    writeFileSync(f.p('empty-list.txt'), '# nothing\n')
    for (const list of ['/nonexistent/personal-denylist.txt', f.p('empty-list.txt')]) {
      rmSync(f.p('state'), { recursive: true, force: true }) // forget the verdict on this tip
      await f.run({ LAND_BROKER_LIST: list })
      expect(last(f)).toMatchObject({ verdict: 'REFUSED', text: expect.stringContaining('the scan cannot run') })
    }
    expect(f.gateRuns()).toEqual([])
    expect(f.mainSha()).toBe(before)
    expect(f.ok(f.origin, 'for-each-ref', 'refs/personal-ok/')).toBe('')
  })

  it('private data is refused, and what it matched is in no post, result, status line or log', async () => {
    const f = fixture()
    const before = f.mainSha()
    f.ready('leak', { 'src/notes.txt': `one\ntwo ${FAKE} three\n` })
    const r = await f.run()
    expect(last(f)?.verdict).toBe('REFUSED')
    expect(f.mainSha()).toBe(before)
    const shown = f.lines(f.p('state/results.tsv'), f.p('posts.log')) + f.fleetLine() + r.out + r.err + f.brokerLog()
    expect(shown.toLowerCase()).not.toContain('quillmoor')
    expect(f.brokerLog()).toContain('src/notes.txt:2')
    expect(f.brokerLog()).not.toMatch(/rule line/)
  })

  it('no home path and no token is in a post, result or status line, whatever the gate prints', async () => {
    const f = fixture()
    const secrets = [
      `gh${'p_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'}`,
      `sk${'-abcdef0123456789abcdef0123'}`,
      'a'.repeat(40),
    ]
    f.ready('leaky', { 'apps/web/src/b.ts': 'b\n' })
    const paths = `${MAC_HOME}/work/a.test.ts /home/alex/x /private/var/folders/aa/bb`
    writeFileSync(join(f.ctl, 'fail'), ` FAIL  |scripts| ${secrets.join(' ')} > fails at ${paths}\n`)
    await f.run()
    expect(last(f)?.verdict).toBe('REFUSED')
    const shown = f.lines(f.p('state/results.tsv'), f.p('posts.log')) + f.fleetLine()
    for (const bad of ['/Users/', '/home/', '/private/', ...secrets]) expect(shown).not.toContain(bad)
  })

  it('a stop holds one branch or all of them, until it is cleared', async () => {
    const f = fixture()
    f.ready('held', { 'apps/web/src/b.ts': 'b\n' }, { when: T0 })
    f.ready('free', { 'apps/web/src/c.ts': 'c\n' }, { when: T0 + 1 })
    f.stop('held', 'freeze this one')
    await f.run()
    expect(verdicts(f)['cyclops/held']).toBe('STOPPED stopped by refs/fleet/stop/held (freeze this one)')
    expect(f.mainSubjects().slice(0, 2)).toEqual(['change free', 'base'])
    f.stop('all', 'release freeze')
    f.clearStop('held')
    await f.run()
    expect(last(f)?.text).toBe('stopped by refs/fleet/stop/all (release freeze)')
    f.clearStop('all')
    await f.run()
    expect(f.mainSubjects()[0]).toBe('change held')
  })

  it('a branch cannot change how it is landed: not by its own gate, push script, hook, install scripts or name, nor by an edit in the checkout', async () => {
    const f = fixture()
    const mark = join(f.ctl, 'ref-code-ran')
    const run = `#!/bin/bash\n${touchLine(mark)}\nexit 0\n`
    // the folder a session edits: a helper that refuses everything; and hooks switched on, as in a real checkout
    writeFileSync(join(f.repo, 'scripts/verified-trailer.sh'), '#!/bin/bash\nexit 1\n')
    f.ok(f.repo, 'config', 'core.hooksPath', '.githooks')
    const bin = f.p('shim-pnpm')
    mkdirSync(bin)
    writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\necho "$@" > "$STUB_CTL/pnpm.args"\n', { mode: 0o755 })
    f.env.LAND_BROKER_PATH = `${bin}:${f.env.LAND_BROKER_PATH}`
    f.env.LAND_BROKER_PREPARE = '' // the default install step
    const tip = f.ready('evil', {
      'scripts/gate.sh': run,
      'scripts/gate-push.sh': run,
      'scripts/gate/plan.sh': `${touchLine(mark)}\n`,
      '.githooks/pre-push': run,
    })
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's ${IFS}, on purpose
    for (const bad of ['cyclops/x;touch${IFS}pwned', 'cyclops/$(id)', "cyclops/it's", 'Bad_Machine/x', 'loose'])
      f.git(f.mach, 'push', '-q', '--no-verify', 'origin', `${tip}:refs/heads/ready/${bad}`)
    rmSync(mark, { force: true }) // the fixture's own pushes ran the hook
    const r = await f.run()
    expect(r.code, r.err).toBe(0)
    expect(f.results().map((x) => `${x.id} ${x.verdict}`)).toEqual(['cyclops/evil LANDED'])
    expect(existsSync(mark)).toBe(false)
    expect(existsSync(join(f.T, 'pwned')) || existsSync(f.p('wt/pwned'))).toBe(false)
    const install = readFileSync(join(f.ctl, 'pnpm.args'), 'utf8')
    for (const flag of ['--frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile']) expect(install).toContain(flag)
  })

  it("the branch's code never sees the private list or the environment the broker was started in, and a failed check before the gate refuses it", async () => {
    const f = fixture()
    const look = (n: string) =>
      `env > '${f.ctl}/env-${n}'; [ -e scripts/personal-denylist.txt ] && echo present > '${f.ctl}/list-in-${n}'; true`
    f.ready('listy', { 'apps/web/src/b.ts': 'b\n' })
    writeFileSync(join(f.ctl, 'during'), look('gate'))
    const env = { THREAD_SENTINEL: 'owner-thread-secret-value', LAND_BROKER_PREPARE: look('prepare') }
    await f.run({ ...env, LAND_BROKER_PRE_CMD: look('pre') })
    expect(last(f)?.verdict).toBe('LANDED') // the scan did use the list
    for (const n of ['prepare', 'pre', 'gate']) {
      expect(existsSync(join(f.ctl, `list-in-${n}`)), n).toBe(false)
      expect(readFileSync(join(f.ctl, `env-${n}`), 'utf8'), n).not.toContain('THREAD_SENTINEL')
    }
    f.ready('pre', { 'apps/web/src/d.ts': 'd\n' })
    await f.run({ LAND_BROKER_PRE_CMD: 'echo "broker: pre-land: biome failed"; exit 1' })
    expect(last(f)).toMatchObject({ verdict: 'REFUSED', text: 'pre-land: biome failed' })
    expect(f.gateRuns()).toHaveLength(1)
  })

  // skip: the real seatbelt (sandbox-exec) exists on macOS only
  it.skipIf(process.platform !== 'darwin')(
    'with the seatbelt on, the checks run in it with a throwaway home, and the gate is told to use it',
    async () => {
      const f = fixture()
      delete f.env.LAND_BROKER_TEST_WRAP
      f.env.LAND_BROKER_SEATBELT = '1'
      f.ready('w1', { 'apps/web/src/b.ts': 'b\n' })
      await f.run({ LAND_BROKER_PRE_CMD: `echo "$HOME" > '${f.ctl}/pre-home'` })
      expect(last(f)?.verdict).toBe('LANDED')
      expect(readFileSync(join(f.ctl, 'pre-home'), 'utf8')).toMatch(/broker-home\./)
      const env = readFileSync(join(f.ctl, 'gate-env'), 'utf8')
      expect(env).toContain(`GATE_TEST_WRAP=bash ${f.p('wt/broker-pin/scripts/gate/broker-test-wrap.sh')}`)
      expect(env).toContain(`BROKER_PRIVATE_LIST=${f.p('list.txt')}`)
    },
  )

  it('a leftover list of worktrees that names another folder deletes nothing', async () => {
    const f = fixture()
    mkdirSync(f.p('victim'))
    writeFileSync(f.p('victim/precious.txt'), 'keep\n')
    mkdirSync(f.p('state/made'), { recursive: true })
    writeFileSync(f.p('state/made/victim'), `${f.p('wt')}/../victim\n`)
    writeFileSync(f.p('state/made/other'), `${f.p('victim')}\n`)
    await f.run()
    expect(existsSync(f.p('victim/precious.txt'))).toBe(true)
  })
})
