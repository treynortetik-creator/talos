// scripts/land-broker.sh: what is approved, stamped, scanned and green lands on main, oldest first; everything else is refused, and nothing in a
// branch decides how it is landed. The real broker, gate-push and personal checks on a temp origin; the gate itself is a stand-in.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { execSyncIn, fixture } from './land-broker-helpers'
import { FAKE } from './personal-watch-fixture'

type F = ReturnType<typeof fixture>
const last = (f: F) => f.results().at(-1)

describe.concurrent('land-broker.sh', () => {
  it('a branch waits for an approval of exactly its tip, in a file only the owner can write', async () => {
    const f = fixture()
    const before = f.mainSha()
    const tip = f.ready('gi', { 'scripts/new-helper.sh': 'echo hi\n' }, { approve: false })
    const file = f.approve('cyclops', 'gi', before)
    await f.run()
    expect(last(f)?.verdict).toBe('WAITING')
    expect(f.mainSha()).toBe(before)
    f.approve('cyclops', 'gi', tip)
    chmodSync(file, 0o666)
    await f.run()
    expect(last(f)?.verdict).toBe('WAITING')
    expect(f.mainSha()).toBe(before)
    chmodSync(file, 0o600)
    // main gained a gate input since the read: what was approved is not what would run
    execSyncIn(f.other, f.otherPushesToMain('scripts/new-gate-input.sh'))
    const updated = f.mainSha()
    await f.run()
    expect(last(f)?.verdict).toBe('WAITING')
    expect(f.mainSha()).toBe(updated)
    expect(f.gateRuns()).toEqual([])
    f.approve('cyclops', 'gi', tip)
    await f.run()
    expect(last(f)?.verdict).toBe('LANDED')
    expect(f.mainSha()).not.toBe(updated)
  })

  it('a valid stamp cannot override a failed gate', async () => {
    const f = fixture()
    const before = f.mainSha()
    f.ready('stamped', { 'apps/web/src/b.ts': 'b\n' })
    writeFileSync(join(f.ctl, 'fail'), 'noise\n FAIL  |scripts| scripts/x.test.ts > the broken thing\n')
    await f.run()
    expect(last(f)?.verdict).toBe('REFUSED')
    expect(f.mainSha()).toBe(before)
  })

  it('with an empty private list, nothing lands: the scan cannot run', async () => {
    const f = fixture()
    const before = f.mainSha()
    f.ready('nolist', { 'apps/web/src/b.ts': 'b\n' })
    writeFileSync(f.p('empty-list.txt'), '# nothing\n')
    await f.run({ LAND_BROKER_LIST: f.p('empty-list.txt') })
    expect(last(f)?.verdict).toBe('REFUSED')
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
  })

  it("the branch's code never sees the private list or the environment the broker was started in", async () => {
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
  })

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
