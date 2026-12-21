// gate-reads: scripts/release-cut.sh scripts/release-cut-world.ts scripts/leftover-check.sh scripts/check-no-personal.sh scripts/denylist.generic.txt scripts/export-public.sh scripts/*noci* apps/desktop/scripts/*noci*
// scripts/release-cut.sh, run for real against a throwaway release machine (scripts/release-cut-world.ts): a real git checkout, real
// bare origin and public repos, the real leftover-check.sh, and stand-ins for gh, curl, the signing and build scripts. One test per
// lesson of 12/17-12/18 (the lesson- tests), one per refusal. A refusal is ONE line, "release-cut: step N: <why>", exit 1.
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FIVE, FRESH, makeWorld, STALE, TAG, VERSION, type World } from './release-cut-world.ts'
import { ROOT } from './size-report.ts'

const made: World[] = []
const world = (o?: Parameters<typeof makeWorld>[0]) => {
  const w = makeWorld(o)
  made.push(w)
  return w
}
afterEach(() => {
  for (const w of made.splice(0)) w.cleanup()
})
const count = (text: string, needle: string) => text.split('\n').filter((l) => l.includes(needle)).length
/** a refusal: exit 1, exactly one line on stderr, naming the step */
const refused = (r: { status: number | null; lines: string[] }, step: number, why: RegExp) => {
  expect(r.status).toBe(1)
  expect(r.lines).toHaveLength(1)
  expect(r.lines[0]).toMatch(new RegExp(`^release-cut: step ${step}: `))
  expect(r.lines[0]).toMatch(why)
}

describe('the whole cut', () => {
  it('runs steps 1-4 in order and leaves the markers, the tag and an RC (never the latest, public main unmoved)', () => {
    const w = world()
    w.setRuns([w.pushRun()])
    const r = w.cut()
    expect(r.err).toBe('')
    expect(r.status).toBe(0)
    // statuses were read only after the run list showed the run completed
    const log = w.gh()
    expect(log).toContain(
      `workflow run ci-runner.yml --repo owner/private --ref main -f ref=${w.sha} -f run_anyway=true -f release=true`,
    )
    expect(log).toContain('run cancel 777')
    expect(log).not.toContain('release edit')
    const calls = w.calls()
    expect(calls).toContain(`publish-public --parent mac-v1.2.2 ${w.pub} ${w.workBase}/talos-pub-${VERSION}`)
    const pubSha = w.pubRef(`refs/tags/${TAG}`)
    expect(calls).toContain(`release-app public=${pubSha} signid=set`)
    const publishes = calls.split('\n').filter((l) => l.startsWith('release-publish '))
    expect(publishes).toHaveLength(2)
    expect(publishes[0]).toMatch(new RegExp(`^release-publish ${TAG} --rc --dir .* --dry-run$`))
    expect(publishes[1]).toMatch(
      new RegExp(`^release-publish ${TAG} --rc --dir .*talos-rel-out-${VERSION} --ci-repo owner/private`),
    )
    expect(publishes[1]).not.toContain('--dry-run')
    expect(calls).toContain(`check-relay-image ${VERSION}`)
    expect(w.pubRef('refs/heads/main')).not.toBe(pubSha) // only the tag was pushed
    for (const n of ['1', '2', '3', '4'])
      expect(readFileSync(w.markerFile(`${n}.done`), 'utf8').split('\n')[0]).toBe(w.sha)
    expect(readFileSync(w.markerFile('3.done'), 'utf8')).toContain(`public=${pubSha}`)
    expect(r.out).toContain(`promote ${VERSION}`)
  })

  it('noci-copies-unneeded: no -noci file is named by the script, and none is in the repo', () => {
    const text = readFileSync(join(ROOT, 'scripts/release-cut.sh'), 'utf8')
    expect(text).not.toMatch(/noci/i)
    expect(readdirSync(join(ROOT, 'scripts')).filter((f) => /noci/i.test(f))).toEqual([])
    expect(readdirSync(join(ROOT, 'apps/desktop/scripts')).filter((f) => /noci/i.test(f))).toEqual([])
  })
})

describe('step 0: inputs, before anything is touched', () => {
  it.each(['TALOS_RELEASE_SIGN_ID', 'ASC_KEY_PATH', 'ASC_KEY_ID', 'ASC_ISSUER_ID', 'TALOS_RELEASE_KEY'])(
    'missing-secret-refuses-before-dispatch: a secret name unset refuses, with no gh workflow run and no marker (%s)',
    (name) => {
      const w = world()
      const r = w.cut({ [name]: undefined })
      refused(r, 0, new RegExp(`^release-cut: step 0: ${name} is not set`))
      expect(w.gh()).not.toContain('workflow run')
      expect(w.calls()).toBe('')
    },
  )
  it('a key file that is not there refuses', () => {
    const w = world()
    const r = w.cut({ TALOS_RELEASE_KEY: join(w.dir, 'nope') })
    refused(r, 0, /TALOS_RELEASE_KEY does not name a file/)
  })
  it('no output carries a secret value', () => {
    const w = world()
    const all = w.cut({ TALOS_RELEASE_SIGN_ID: 'a-secret-identity-value' })
    expect(all.out + all.err + w.gh() + w.calls()).not.toContain('a-secret-identity-value')
  })
  it('gh signed in as another account refuses before the dispatch', () => {
    const w = world()
    w.wr('login', 'someone-else')
    refused(w.cut(), 0, /signed in as someone-else, not treynortetik-creator/)
    expect(w.gh()).not.toContain('workflow run')
  })
  it('a dirty checkout refuses', () => {
    const w = world()
    writeFileSync(join(w.rel, 'stray.txt'), 'x')
    refused(w.cut(), 0, /not clean/)
  })
  it('a package.json that is not the version refuses', () => {
    const w = world()
    const v = w.run(['cut', '1.2.4', w.notes])
    refused(v, 0, /package.json says version '1.2.3', not 1.2.4/)
  })
})

describe('the private work folder', () => {
  it('defaults to ~/.cache/talos-release with the markers in a 0700 state folder inside it (never a shared or synced folder)', () => {
    const w = world()
    const home = join(w.dir, 'home')
    mkdirSync(home)
    const r = w.cut({
      RELEASE_CUT_WORK_BASE: undefined,
      RELEASE_CUT_STATE: undefined,
      HOME: home,
      W_OUT: join(home, `.cache/talos-release/talos-rel-out-${VERSION}`),
    })
    expect(r.err).toBe('')
    expect(r.status).toBe(0)
    const base = join(home, '.cache/talos-release')
    expect(statSync(base).mode & 0o777).toBe(0o700)
    expect(statSync(join(base, 'state')).mode & 0o777).toBe(0o700)
    expect(statSync(join(base, 'state', `release-${VERSION}`)).mode & 0o777).toBe(0o700)
    expect(readFileSync(join(base, 'state', `release-${VERSION}`, 'step-4.done'), 'utf8')).toContain(w.sha)
    expect(readFileSync(join(ROOT, 'scripts/release-cut.sh'), 'utf8')).not.toMatch(
      /\/Users\/|Talos-shared\/state\)|\/tmp\/talos/,
    )
  })
  const freshBase = (w: World) => join(w.dir, 'fresh-base')
  it.each([
    ['a missing secret', { TALOS_RELEASE_KEY: undefined }, () => {}],
    ['gh signed in as someone else', {}, (w: World) => w.wr('login', 'someone-else')],
  ] as const)(
    'R1-6: nothing is created on disk before the notes, the secrets and gh are checked (%s)',
    (what, extra, setup) => {
      const w = world()
      setup(w)
      const r = w.cut({ RELEASE_CUT_WORK_BASE: freshBase(w), RELEASE_CUT_STATE: undefined, ...extra })
      expect(r.status, what).toBe(1)
      expect(existsSync(freshBase(w)), what).toBe(false)
    },
  )
  it('R1-6: nothing is created on disk before the notes, the secrets and gh are checked (missing notes)', () => {
    const base = freshBase
    const w = world()
    expect(
      w.run(['cut', VERSION, join(w.dir, 'no-notes')], { RELEASE_CUT_WORK_BASE: base(w), RELEASE_CUT_STATE: undefined })
        .status,
    ).toBe(1)
    expect(existsSync(base(w))).toBe(false)
  })
  it.each(['markers', `release-${VERSION}`])(
    'R1-1: a state folder (or its base) owned by another uid, or not 0700, is refused: a forged marker is never believed (%s owned)',
    (suffix) => {
      const w = world()
      mkdirSync(join(w.marks, `release-${VERSION}`), { mode: 0o700 })
      w.wr('fake-owner', `0 ${suffix}`)
      refused(w.cut(), 0, new RegExp(`${suffix}.* is owned by uid 0, not by you`))
      expect(w.gh()).not.toContain('workflow run')
    },
  )
  it('R1-1: a state folder (or its base) owned by another uid, or not 0700, is refused: a forged marker is never believed (mode 755)', () => {
    const w = world()
    const sd = join(w.marks, `release-${VERSION}`)
    mkdirSync(sd)
    chmodSync(sd, 0o755)
    writeFileSync(join(sd, 'step-4.done'), `${w.sha}\npublic=${'c'.repeat(40)}\n`) // a forged verify marker for this very sha
    refused(w.promote(), 0, /has mode 755, not 700/)
    expect(w.gh()).not.toContain('release edit')
  })
  it('R1-1: a symlinked marker is refused', () => {
    const w = world()
    const sd = join(w.marks, `release-${VERSION}`)
    mkdirSync(sd, { mode: 0o700 })
    writeFileSync(join(w.dir, 'forged'), `${w.sha}\n`)
    symlinkSync(join(w.dir, 'forged'), join(sd, 'step-1.done'))
    refused(w.cut(), 0, /marker step-1\.done is a symlink or not a plain file/)
    expect(w.gh()).not.toContain('workflow run')
  })
  it('R1-7: the relay image check is told its owner and runs from the checkout, whatever folder the cut is started from', () => {
    const w = world()
    expect(w.run(['cut', VERSION, w.notes], {}, w.dir).status).toBe(0)
    const line =
      w
        .calls()
        .split('\n')
        .find((l) => l.startsWith('check-relay-image')) ?? ''
    expect(line).toContain('owner=treynortetik-creator')
    expect(line).toMatch(/cwd=\S*\/rel$/)
  })
  it('a base that others can read or enter (not 0700) is refused before anything runs', () => {
    const w = world()
    chmodSync(w.workBase, 0o755)
    refused(w.cut(), 0, /has mode 755, not 700/)
    expect(w.gh()).not.toContain('workflow run')
  })
  it('a base that is a symlink is refused', () => {
    const w = world()
    const real = join(w.dir, 'elsewhere')
    mkdirSync(real, { mode: 0o700 })
    symlinkSync(real, join(w.dir, 'link'))
    refused(w.cut({ RELEASE_CUT_WORK_BASE: join(w.dir, 'link') }), 0, /is a symlink/)
  })
  it.each([
    ['/work', () => {}],
    [`talos-pub-${VERSION}`, (w: World) => mkdirSync(join(w.workBase, `talos-pub-${VERSION}`))],
    [`talos-rel-out-${VERSION}`, (w: World) => mkdirSync(join(w.workBase, `talos-rel-out-${VERSION}`))],
  ] as const)('a base, a work folder or an out folder owned by another uid is refused (%s)', (suffix, make) => {
    const w = world()
    make(w)
    w.wr('fake-owner', `0 ${suffix}`)
    refused(w.cut(), 0, new RegExp(`${suffix.replace('/', '')}.* is owned by uid 0, not by you`))
    expect(w.gh()).not.toContain('workflow run')
  })
  it('a symlinked out folder is refused, and what it points at is never removed', () => {
    const w = world()
    const victim = join(w.dir, 'victim')
    mkdirSync(victim)
    writeFileSync(join(victim, 'keep.txt'), 'mine')
    symlinkSync(victim, w.out)
    refused(w.cut(), 0, /talos-rel-out-1\.2\.3 is a symlink/)
    expect(readFileSync(join(victim, 'keep.txt'), 'utf8')).toBe('mine')
  })
  it('a symlinked out folder planted after a failed run is refused on the rerun, and what it points at is never removed', () => {
    // planted between a failed run and its rerun: the rerun refuses before step 4 builds or removes anything
    const w2 = world()
    w2.wr('publish-fails')
    refused(w2.cut(), 4, /release-publish\.sh --rc --dry-run refused/)
    rmSync(w2.out, { recursive: true })
    mkdirSync(join(w2.dir, 'victim2'))
    writeFileSync(join(w2.dir, 'victim2', 'keep.txt'), 'mine')
    symlinkSync(join(w2.dir, 'victim2'), w2.out)
    rmSync(join(w2.state, 'publish-fails'))
    refused(w2.cut(), 0, /is a symlink/)
    expect(existsSync(join(w2.dir, 'victim2', 'keep.txt'))).toBe(true)
  })
  it('an out folder that is still there after the removal refuses', () => {
    const w = world()
    mkdirSync(w.out)
    writeFileSync(join(w.out, 'planted.txt'), 'x')
    w.wr('rm-noop')
    refused(w.cut(), 4, /talos-rel-out-1\.2\.3 is still there after removing it/)
  })
  it('the folder step 4 builds in is mode 0700', () => {
    const ok = world()
    expect(ok.cut().status).toBe(0)
    expect(statSync(ok.out).mode & 0o777).toBe(0o700)
  })
})

describe('step 1: preflight', () => {
  it('sha-not-on-main-refuses', () => {
    const w = world({ offMain: true })
    refused(w.cut(), 1, /is not on origin\/main/)
    expect(w.gh()).not.toContain('workflow run')
  })
  it('a reviewed commit on origin/handoff/* that is not in the candidate refuses, and is listed', () => {
    const w = world({ leftover: true })
    const r = w.cut()
    expect(r.status).toBe(1)
    expect(r.err).toContain('pilot | ')
    expect(r.err).toContain('Reviewed fix that never landed')
    expect(r.lines[r.lines.length - 1]).toMatch(
      /^release-cut: step 1: reviewed commits on origin\/handoff\/\* are not in/,
    )
    expect(w.gh()).not.toContain('workflow run')
  })
  describe('RELEASE_CUT_DEFER', () => {
    const deferFile = (w: { rel: string }, text: string) => {
      const f = join(w.rel, '..', 'defer.txt')
      writeFileSync(f, text)
      return f
    }
    it('a listed branch is no leftover: the cut goes on, and says so once on stderr', () => {
      const w = world({ leftover: true })
      const r = w.cut({ RELEASE_CUT_DEFER: deferFile(w, 'handoff/pilot\n') })
      expect(r.status).toBe(0)
      expect(r.err.match(/release-cut: deferred: handoff\/pilot/g)).toHaveLength(1)
    })
    it('an unlisted leftover beside a deferred one still refuses, and is named', () => {
      const w = world({ leftover: true, extraLeftover: ['later'] })
      const r = w.cut({ RELEASE_CUT_DEFER: deferFile(w, 'handoff/later\n') })
      expect(r.status).toBe(1)
      expect(r.err).toContain('release-cut: deferred: handoff/later')
      expect(r.err).toContain('pilot | ')
      expect(r.err).not.toContain('later | ')
      expect(r.lines.at(-1)).toMatch(/^release-cut: step 1: reviewed commits on origin\/handoff\/\* are not in/)
    })
    it('a missing file refuses in one line', () => {
      const w = world({ leftover: true })
      refused(w.cut({ RELEASE_CUT_DEFER: join(w.rel, '..', 'nope.txt') }), 1, /RELEASE_CUT_DEFER/)
    })
    it('a listed name that is no handoff branch refuses in one line (a typo never passes)', () => {
      const w = world({ leftover: true })
      refused(w.cut({ RELEASE_CUT_DEFER: deferFile(w, 'handoff/pilott\n') }), 1, /handoff\/pilott/)
    })
    it('matching is by whole name: a prefix of a branch does not defer it', () => {
      const w = world({ extraLeftover: ['later', 'later-2'] })
      const r = w.cut({ RELEASE_CUT_DEFER: deferFile(w, 'handoff/later\n') })
      expect(r.status).toBe(1)
      expect(r.err).toContain('later-2 | ')
    })
    it('comments and blank lines are ignored', () => {
      const w = world({ leftover: true })
      const r = w.cut({ RELEASE_CUT_DEFER: deferFile(w, '# after the cut\n\n  \nhandoff/pilot\n# done\n') })
      expect(r.status).toBe(0)
      expect(r.err).toContain('release-cut: deferred: handoff/pilot')
    })
  })
  it('R1-5: the handoff branches are fetched (from a second clone, not a tracking ref this checkout already has), and deleted ones pruned', () => {
    const w = world({ leftover: true })
    expect(existsSync(join(w.rel, '.git/refs/remotes/origin/handoff'))).toBe(false)
    const r = w.cut()
    expect(r.status).toBe(1)
    expect(r.lines.at(-1)).toMatch(/reviewed commits on origin/)
  })
  it('R1-5: a branch origin deleted is no leftover any more, though this checkout still had its tracking ref', () => {
    // a branch origin deleted is no leftover any more, though this checkout still had its tracking ref
    const stale = world({ staleHandoff: true })
    expect(existsSync(join(stale.rel, '.git/refs/remotes/origin/handoff/pilot'))).toBe(true)
    expect(stale.cut().status).toBe(0)
  })
  it('kit-change-same-version-refuses and lesson-kit-bump-1217: a kit that differs under the same kit/VERSION refuses', () => {
    const w = world({ kitSameVersion: true })
    refused(w.cut(), 1, /the kit differs from mac-v1\.2\.2 under the same kit\/VERSION/)
    expect(w.calls()).not.toContain('publish-public')
    expect(w.gh()).not.toContain('workflow run')
  })
  it('kit-base-public-export: a private-only kit file the export leaves out does not refuse the cut', () => {
    const w = world({ privateKitFile: true })
    const r = w.cut()
    expect(r.status).toBe(0)
    expect(w.kitLog()).toMatch(/--base-tree \S+ --tree \S+/)
  })
  it('kit-export-fails: a failing export-public.sh refuses step 1 in one line', () => {
    const w = world({ exportFails: true })
    refused(w.cut(), 1, /^release-cut: step 1: .*export-public\.sh/)
    expect(w.calls()).not.toContain('publish-public')
  })
  it('lesson-base-tree-1217: the kit is checked against the parent release tree (--base-tree), the check that --base cannot do', () => {
    const w = world({ kitSameVersion: true })
    w.cut()
    const log = w.kitLog()
    expect(log).toMatch(/--base-tree \S+ --tree \S+/)
    expect(log).not.toMatch(/--base( |$)/)
    // and a --base style run (which the stand-in passes) is not what decides: the cut still refused
    expect(w.markers()).toBe('')
  })
  it('lesson-ci-release-env-1217: the kit-bump test runs with CI_RELEASE=1, and a failure under it refuses', () => {
    const w = world()
    w.wr('bump-fails-in-release')
    const r = w.cut()
    refused(r, 1, /kit-version-bump\.test\.ts fails with CI_RELEASE=1/)
    expect(w.calls()).toContain('pnpm exec vitest run scripts/kit-version-bump.test.ts CI_RELEASE=1')
    expect(w.gh()).not.toContain('workflow run')
  })
  it('a token shape in the checkout refuses', () => {
    const w = world()
    w.wr('token-shape')
    refused(w.cut(), 1, /a provider token shape is in the checkout/)
  })
  it('notes with a home path refuse', () => {
    const w2 = world()
    writeFileSync(w2.notes, `Fixes for ${'/Us' + 'ers/someone/talos'}\n`)
    refused(w2.cut(), 1, /notes file did not pass the personal-data check/)
  })
  it('a tag already on the public repo (not made by this script) refuses', () => {
    const w = world({ tagOnPublic: true })
    refused(w.cut(), 1, /tag mac-v1\.2\.3 is already on the public repo/)
  })
  it('a work folder that is not empty refuses', () => {
    const w = world()
    mkdirSync(join(w.workBase, `talos-pub-${VERSION}`))
    writeFileSync(join(w.workBase, `talos-pub-${VERSION}`, 'left'), 'x')
    refused(w.cut(), 1, /is not empty/)
  })
})

describe('step 2: the release run', () => {
  it('lesson-nightly-overlap-1218: a nightly run in progress refuses, and no release run is dispatched', () => {
    const w = world()
    w.setRuns([w.nightlyRun()])
    refused(w.cut(), 2, /a nightly run is queued or running/)
    expect(w.gh()).not.toContain('workflow run')
  })
  it('finds the run by event, branch, title and creation time: stale and look-alike runs are never taken', () => {
    const w = world()
    expect(w.cut().status).toBe(0)
    expect(readFileSync(w.markerFile('2.run'), 'utf8')).toContain('run=555')
  })
  it('lesson-push-run-skip-1217: a push run posting "skipped (no desktop changes)" refuses; a run not yet completed waits', () => {
    const w = world()
    w.setStatuses(FIVE, { desktop: ['success', 'skipped (no desktop changes)'] })
    refused(w.cut(), 2, /local-ci\/desktop on \w+ says "skipped \(no desktop changes\)"/)
  })
  it('lesson-push-run-skip-1217: a run not yet completed waits', () => {
    // waiting: in progress for three list calls; statuses are read only after the list that shows it completed
    const w2 = world()
    w2.setRuns([w2.pushRun()])
    w2.wr('wait-polls', '3')
    expect(w2.cut().status).toBe(0)
    const lines = w2.gh().split('\n')
    const lists = lines.map((l, i) => (l.includes('run list') ? i : -1)).filter((i) => i >= 0)
    const read = lines.findIndex((l) => l.includes('statuses read'))
    expect(lists.length).toBeGreaterThanOrEqual(5)
    expect(read).toBeGreaterThan(lists[lists.length - 1]!)
    expect(w2.gh()).toContain('run cancel 777')
  })
  it.each(['skipped: no mod inputs changed since abc1234', 'passed on delphi, skipped 3 steps', 'Skipped'])(
    'skipped-job-refuses: any "skipped" status, in any wording, refuses (%s)',
    (desc) => {
      const w = world()
      w.setStatuses(FIVE, { mod: ['success', desc] })
      refused(w.cut(), 2, /local-ci\/mod on \w+ says ".*": a release skips nothing/)
    },
  )
  it('skipped-job-refuses: a check run with no (release) mark refuses', () => {
    const w = world()
    w.setStatuses(FIVE, { check: ['success', 'passed on delphi in 9s'] })
    refused(w.cut(), 2, /no "\(release\)" mark/)
  })
  it('skipped-job-refuses: a failed job refuses', () => {
    const w2 = world()
    w2.setStatuses(FIVE, { image: ['failure', 'failed on delphi'] })
    refused(w2.cut(), 2, /local-ci\/image on \w+ is failure, not success/)
  })
  it('a required job with no status refuses, and the list is the one ci-local --print-jobs gives (six with nyx)', () => {
    const w = world({ jobs: [...FIVE, 'nyx'] })
    w.setStatuses(FIVE)
    refused(w.cut(), 2, /local-ci\/nyx has no status on \w+ \(required: check,mod,image,desktop,mobile,nyx\)/)
    expect(w.calls()).toContain(`ci-local --print-jobs --full ${w.sha}`)
  })
  it('R1-2: nyx is required whenever the tree has apps/nyx, whatever this shell has set; a red nyx refuses', () => {
    const w = world({ nyxTree: true }) // the stand-in list is the five (as ci-local prints without NYX_TEST_ADMIN_URL), the env has no NYX_TEST_ADMIN_URL
    expect(w.env.NYX_TEST_ADMIN_URL).toBeUndefined()
    w.setStatuses(FIVE, {}, [`local-ci/nyx\tfailure\tfailed on delphi\t${FRESH}`])
    refused(w.cut(), 2, /local-ci\/nyx on \w+ is failure, not success/)
  })
  it('R1-2: nyx is required whenever the tree has apps/nyx; no nyx status refuses', () => {
    const none = world({ nyxTree: true })
    refused(none.cut(), 2, /local-ci\/nyx has no status on \w+ \(required: check,mod,image,desktop,mobile,nyx\)/)
  })
  it('R1-2: nyx is required whenever the tree has apps/nyx; a green nyx passes', () => {
    const ok = world({ nyxTree: true })
    ok.setStatuses(FIVE, {}, [`local-ci/nyx\tsuccess\tpassed on delphi in 9s\t${FRESH}`])
    expect(ok.cut().status).toBe(0)
  })
  it('R1-2: any other local-ci/* context that is not a plain pass refuses', () => {
    const w = world()
    w.setStatuses(FIVE, {}, [`local-ci/quick\terror\tthe Mac slept\t${FRESH}`])
    refused(w.cut(), 2, /local-ci\/quick on \w+ is error .* every local-ci\/\* context of a release sha must pass/)
  })
  it('RELEASE-CUT-EXTRA-CTX: a cancelled extra local-ci/* context (the push run the release run cancelled) is ignored', () => {
    const w = world()
    w.setStatuses(FIVE, {}, [
      `local-ci/quick\terror\tnot tested: run cancelled before this job reported (on delphi); re-run\t${FRESH}`,
    ])
    expect(w.cut().status).toBe(0)
  })
  it('RELEASE-CUT-EXTRA-CTX: a cancelled REQUIRED job still refuses', () => {
    const w = world()
    w.setStatuses(
      FIVE,
      { check: ['error', 'not tested: run cancelled before this job reported (on delphi); re-run'] },
      [],
    )
    refused(w.cut(), 2, /local-ci\/check on \w+ is error, not success/)
  })
  it('R1-2: a stale failing local-ci/* context beside a fresh pass is ignored', () => {
    const ok = world()
    ok.setStatuses(FIVE, {}, [
      `local-ci/quick\tsuccess\tpassed on delphi in 4s\t${FRESH}`,
      `local-ci/quick\terror\told\t${STALE}`,
    ])
    expect(ok.cut().status).toBe(0)
  })
  it('R1-3: a refusal between the dispatch and finding the run never leads to a second dispatch', () => {
    const w = world()
    w.setRuns([], { createdAt: STALE })
    refused(w.cut(), 2, /did not show up in the run list .* \(it will not dispatch again\)/)
    expect(readFileSync(w.markerFile('2.run'), 'utf8')).toMatch(/^[0-9a-f]{40}\ndispatched=\d{4}-/)
    w.setRuns() // the run is listed now
    const r = w.cut()
    expect(r.status).toBe(0)
    expect(count(w.gh(), 'workflow run')).toBe(1)
    expect(readFileSync(w.markerFile('2.run'), 'utf8')).toContain('run=555')
  })
  it('R1-3: a run created a few seconds before the dispatch time still counts (clock skew), one from long before does not', () => {
    const w = world()
    const ago = `${new Date(Date.now() - 20_000).toISOString().slice(0, 19)}Z`
    w.setRuns([], { createdAt: ago })
    expect(w.cut().status).toBe(0)
    expect(readFileSync(w.markerFile('2.run'), 'utf8')).toContain('run=555')
  })
  it('R1-4: a "passed on" status older than the release run (a push run\'s, nothing newer) is not its answer', () => {
    const w = world()
    w.setStatuses(FIVE, { desktop: ['success', 'passed on delphi in 9s', STALE] })
    refused(w.cut(), 2, /local-ci\/desktop on \w+ was last posted 2000-01-01T00:00:00Z, before the release run started/)
  })
  it('lesson-integration-tests-1217: no desktop status (the release desktop job is the integration record) refuses', () => {
    const w = world()
    w.setStatuses(FIVE, { desktop: null })
    refused(w.cut(), 2, /local-ci\/desktop has no status/)
  })
  it('lesson-same-sha-rerun-1218: a failed release run is never dispatched again for the sha', () => {
    const w = world()
    w.wr('conclusion', 'failure')
    refused(w.cut(), 2, /quarantine the flake, new sha/)
    refused(w.cut(), 2, /quarantine the flake, new sha/)
    expect(count(w.gh(), 'workflow run')).toBe(1)
  })
  it('a run that never shows up in the list refuses instead of waiting for ever', () => {
    const w = world()
    w.setRuns([], { createdAt: '2000-01-01T00:00:00Z' })
    refused(w.cut(), 2, /did not show up in the run list/)
  })
})

describe('steps 3 and 4', () => {
  it('public main moved while the snapshot was made refuses, with no step 3 marker', () => {
    const w = world()
    w.wr('pp-moves-main')
    refused(w.cut(), 3, /PUBLIC MAIN MOVED/)
    expect(() => readFileSync(w.markerFile('3.done'))).toThrow()
  })
  it('a moved feed refuses, and writes no verify marker', () => {
    const w = world()
    w.wr('feed-moves')
    refused(w.cut(), 4, /FEED MOVED from 1\.2\.2 to '1\.2\.3'/)
    expect(w.markers()).toBe('')
  })
  it('a release that is not a prerelease refuses', () => {
    const a = world()
    a.wr('publish-not-rc')
    refused(a.cut(), 4, /it is not a prerelease/)
    expect(a.markers()).toBe('')
  })
  it('a download that is not the built zip refuses', () => {
    const b = world()
    b.wr('download.zip', 'other bytes')
    refused(b.cut(), 4, /downloaded zip is not the zip that was built/)
    expect(b.markers()).toBe('')
  })
  it('Gatekeeper saying no refuses', () => {
    const c = world()
    c.wr('spctl-fails')
    refused(c.cut(), 4, /Gatekeeper does not accept the app/)
    expect(c.markers()).toBe('')
  })
  it('the relay image check failing refuses', () => {
    const a = world()
    a.wr('relay-image-fails')
    refused(a.cut(), 4, /the relay image check failed/)
  })
  it('release-publish refusing (no flag skips its CI read) refuses', () => {
    const b = world()
    b.wr('publish-fails')
    refused(b.cut(), 4, /release-publish\.sh --rc --dry-run refused: FAILED: the stub refuses/)
    expect(readFileSync(join(ROOT, 'scripts/release-cut.sh'), 'utf8')).not.toMatch(/--skip|--no-ci|--ci-marker/)
  })
})

describe('resume', () => {
  it('resume-sha-mismatch-refuses: a marker for another sha refuses, naming it', () => {
    const w = world()
    const old = 'a'.repeat(40)
    const dir = join(w.marks, `release-${VERSION}`)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, 'step-1.done'), `${old}\n`)
    refused(w.cut(), 0, /marker step-1\.done is for aaaaaaa, this checkout is /)
    expect(w.gh()).not.toContain('workflow run')
  })
  it('a rerun after a failed step skips the finished steps: no second dispatch, no second snapshot, and a failed step has no marker', () => {
    const w = world()
    w.wr('publish-fails')
    refused(w.cut(), 4, /release-publish\.sh --rc --dry-run refused/)
    expect(w.markers()).toBe('')
    for (const n of ['1', '2', '3']) expect(readFileSync(w.markerFile(`${n}.done`), 'utf8')).toContain(w.sha)
    rmSync(join(w.state, 'publish-fails'))
    const r = w.cut()
    expect(r.status).toBe(0)
    expect(count(w.gh(), 'workflow run')).toBe(1)
    expect(count(w.calls(), 'publish-public')).toBe(1)
    expect(r.out).toContain('step 1: done before (marker), skipped')
    expect(r.out).toContain('step 3: done before (marker), skipped')
    expect(readFileSync(w.markerFile('4.done'), 'utf8')).toContain(w.sha)
    // step 2 is the exception: the statuses were read again
    expect(count(w.gh(), 'statuses read')).toBe(2)
  })
  it('a rerun with the statuses gone bad refuses at step 2 even though step 2 had a marker', () => {
    const w = world()
    w.wr('relay-image-fails')
    expect(w.cut().status).toBe(1)
    w.setStatuses(FIVE, { mod: ['success', 'skipped: no mod inputs changed since abc1234'] })
    refused(w.cut(), 2, /a release skips nothing/)
  })
})

describe('promote', () => {
  const cutThenPromote = () => {
    const w = world()
    expect(w.cut().status).toBe(0)
    return w
  }
  it('promote-without-verify-refuses: no step 4 marker, or one for another sha, refuses', () => {
    const w = world()
    refused(w.promote(), 5, /no verify marker for/)
    expect(w.gh()).not.toContain('release edit')
    const dir = join(w.marks, `release-${VERSION}`)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, 'step-4.done'), `${'b'.repeat(40)}\n`)
    refused(w.promote(), 0, /marker step-4\.done is for bbbbbbb/)
  })
  it('makes the release the latest, confirms the relay :stable digest, and fast-forwards public main to the tag commit', () => {
    const w = cutThenPromote()
    const pubSha = w.pubRef(`refs/tags/${TAG}`)
    const r = w.promote()
    expect(r.err).toBe('')
    expect(r.status).toBe(0)
    expect(w.gh()).toContain(`release edit ${TAG} --repo treynortetik-creator/talos --prerelease=false --latest`)
    expect(w.curl()).toContain('/manifests/stable')
    expect(w.pubRef('refs/heads/main')).toBe(pubSha)
    expect(readFileSync(w.markerFile('5.done'), 'utf8')).toContain(w.sha)
    // again: nothing is edited twice, the push is a no-op
    expect(w.promote().status).toBe(0)
    expect(count(w.gh(), 'release edit')).toBe(1)
  })
  it('promote-non-ff-refuses: public main moved to a commit the tag does not descend from refuses, before the release is edited', () => {
    const w = cutThenPromote()
    const other = join(w.dir, 'other')
    const git = (cwd: string, ...a: string[]) =>
      execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@example.com', ...a], {
        cwd,
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
      })
    git(w.dir, 'clone', '-q', w.pub, other)
    git(other, 'commit', '-q', '--allow-empty', '-m', 'someone moved main')
    git(other, 'push', '-q', 'origin', 'HEAD:main')
    refused(w.promote(), 5, /is not an ancestor of mac-v1\.2\.3.*not a fast-forward, nothing promoted/)
    expect(w.gh()).not.toContain('release edit')
  })
  it('a relay :stable that is not :<version> refuses, and says the release is already public', () => {
    const w = cutThenPromote()
    w.wr('digest-stable', 'sha256:old')
    refused(
      w.promote(),
      5,
      /relay :stable is 'sha256:old' but :1\.2\.3 is 'sha256:aaa': the release is public; run gh workflow run relay-image\.yml/,
    )
    expect(w.pubRef('refs/heads/main')).not.toBe(w.pubRef(`refs/tags/${TAG}`))
  })
})

describe('usage', () => {
  it('bad arguments exit 64 with one line', () => {
    const w = world()
    for (const args of [[], ['cut'], ['cut', '1.2'], ['promote'], ['bump', VERSION]]) {
      const r = spawnSync('bash', [join(w.rel, 'scripts/release-cut.sh'), ...args], {
        cwd: w.rel,
        env: w.env,
        encoding: 'utf8',
      })
      expect(r.status).toBe(64)
      expect(r.stderr.trim().split('\n')).toHaveLength(1)
    }
  })
})
