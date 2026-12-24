// gate-reads: scripts/release-cut.sh scripts/release-carry.sh scripts/release-cut-world.ts scripts/leftover-check.sh scripts/check-no-personal.sh scripts/denylist.generic.txt scripts/export-public.sh scripts/*noci* apps/desktop/scripts/*noci* apps/desktop/scripts/make-dmg.sh apps/desktop/scripts/release-app.sh
// scripts/release-cut.sh, run for real against a throwaway release machine (scripts/release-cut-world.ts): a real git checkout, real
// bare origin and public repos, the real leftover-check.sh, and stand-ins for gh, curl, the signing and build scripts. One test per
// lesson of 12/17-12/18 (the lesson- tests), one per refusal. A refusal is ONE line, "release-cut: step N: <why>", exit 1.
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
  it('no output carries a secret value', () => {
    const w = world()
    const all = w.cut({ TALOS_RELEASE_SIGN_ID: 'a-secret-identity-value' })
    expect(all.out + all.err + w.gh() + w.calls()).not.toContain('a-secret-identity-value')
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
  it('a symlinked out folder is refused, and what it points at is never removed', () => {
    const w = world()
    const victim = join(w.dir, 'victim')
    mkdirSync(victim)
    writeFileSync(join(victim, 'keep.txt'), 'mine')
    symlinkSync(victim, w.out)
    refused(w.cut(), 0, /talos-rel-out-1\.2\.3 is a symlink/)
    expect(readFileSync(join(victim, 'keep.txt'), 'utf8')).toBe('mine')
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
    it('an unlisted leftover beside a deferred one still refuses, and is named', () => {
      const w = world({ leftover: true, extraLeftover: ['later'] })
      const r = w.cut({ RELEASE_CUT_DEFER: deferFile(w, 'handoff/later\n') })
      expect(r.status).toBe(1)
      expect(r.err).toContain('release-cut: deferred: handoff/later')
      expect(r.err).toContain('pilot | ')
      expect(r.err).not.toContain('later | ')
      expect(r.lines.at(-1)).toMatch(/^release-cut: step 1: reviewed commits on origin\/handoff\/\* are not in/)
    })
    it('a listed name that is no handoff branch refuses in one line (a typo never passes)', () => {
      const w = world({ leftover: true })
      refused(w.cut({ RELEASE_CUT_DEFER: deferFile(w, 'handoff/pilott\n') }), 1, /handoff\/pilott/)
    })
  })
  it('kit-change-same-version-refuses and lesson-kit-bump-1217: a kit that differs under the same kit/VERSION refuses', () => {
    const w = world({ kitSameVersion: true })
    refused(w.cut(), 1, /the kit differs from mac-v1\.2\.2 under the same kit\/VERSION/)
    expect(w.calls()).not.toContain('publish-public')
    expect(w.gh()).not.toContain('workflow run')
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
  it('R1-2: nyx is required whenever the tree has apps/nyx; no nyx status refuses', () => {
    const none = world({ nyxTree: true })
    refused(none.cut(), 2, /local-ci\/nyx has no status on \w+ \(required: check,mod,image,desktop,mobile,nyx\)/)
  })
  it('R1-2: any other local-ci/* context that is not a plain pass refuses', () => {
    const w = world()
    w.setStatuses(FIVE, {}, [`local-ci/quick\terror\tthe Mac slept\t${FRESH}`])
    refused(w.cut(), 2, /local-ci\/quick on \w+ is error .* every local-ci\/\* context of a release sha must pass/)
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
})

describe('steps 3 and 4', () => {
  // what release-app.sh's log ends with: its own last line points at the lines above it, which are the reason
  const image = 'release-app: could not make the disk image (see the line above)'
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
  it('a release without the disk image, or with another one than was built, refuses', () => {
    const a = world()
    a.wr('publish-no-dmg')
    refused(a.cut(), 4, /missing the disk image/)
    expect(a.markers()).toBe('')
    const b = world()
    b.wr('download.dmg', 'other bytes')
    refused(b.cut(), 4, /downloaded disk image is not the disk image that was built/)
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

describe('RELEASE_CUT_CARRY: a job may count from an older sha', () => {
  /** a cut whose file names desktop from the older sha; `row` is desktop's status there, `own` the jobs with a status on the release sha, `extra` more rows of it */
  const carried = (
    o: { line?: string; row?: string[]; run?: string; own?: string[]; extra?: string[]; resumed?: string } = {},
  ) => {
    const w = world({ older: true })
    const old = readFileSync(join(w.state, 'older'), 'utf8')
    const url = `https://github.com/${w.env.PUBLISH_CI_REPO}/actions/runs/4242`
    const row = ['success', 'passed on ci-runner in 9s', new Date().toISOString(), 'github-actions[bot]', url]
    w.wr('older.tsv', `local-ci/desktop\t${row.map((v, i) => o.row?.[i] || v).join('\t')}\n`)
    w.wr('older-run', o.run ?? 'workflow_dispatch|main|CI runner release|.github/workflows/ci-runner.yml\n')
    w.setStatuses(o.own ?? FIVE.filter((j) => j !== 'desktop'), {}, o.extra)
    w.wr('carry', `${o.line ?? 'local-ci/desktop OLD tests only'}\n`.replace('OLD', old))
    if (o.resumed) {
      mkdirSync(join(w.marks, `release-${VERSION}`), { recursive: true, mode: 0o700 })
      writeFileSync(w.markerFile('2.run'), `${w.sha}\ndispatched=${o.resumed}\n`)
    }
    return { w, old, r: w.cut({ RELEASE_CUT_CARRY: join(w.state, 'carry') }) }
  }
  it('runs only the other jobs, says what it carried and keeps it in the marker', () => {
    const { w, old, r } = carried()
    expect(r.err).toBe('')
    expect(r.out).toContain(`CARRIED OVER: local-ci/desktop from ${old.slice(0, 7)}, run 4242: tests only`)
    expect(w.gh()).toContain('jobs=check,mod,image,mobile')
    expect(readFileSync(w.markerFile('2.done'), 'utf8')).toContain(`carried=desktop ${old} 4242 tests only`)
  })
  it.each<[string, Parameters<typeof carried>[0], RegExp]>([
    ['a job that is not required', { line: 'local-ci/other OLD why' }, /not a required job/],
    ['no reason', { line: 'local-ci/desktop OLD' }, /no reason given/],
    ['no ancestor', { line: `local-ci/desktop ${'b'.repeat(40)} why` }, /not the full sha of an older commit/],
    ['a red there', { row: ['failure'] }, /not a pass of our runner/],
    ['a skip there', { row: ['', 'skipped: no desktop inputs changed'] }, /not a pass of our runner/],
    ['somebody else posted it', { row: ['', '', '', 'someone'] }, /not a pass of our runner/],
    ['a pass older than a day', { row: ['', '', '2000-01-01T00:00:00Z'] }, /more than a day before the dispatch/],
    ['no release run', { run: 'push|main|CI runner|x\n' }, /not come from a release run/],
    ['red, then green', { extra: ['success', 'failure'].map((x) => `local-ci/desktop\t${x}\t`) }, /it is red or not/],
  ])('refuses before any dispatch: %s', (_, o, why) => {
    const { w, r } = carried(o)
    refused(r, 2, why)
    expect(w.gh()).not.toContain('workflow run')
  })
  it('a resume measures the day from the dispatch, not from now', () => {
    expect(carried({ row: ['', '', '2026-01-01T00:00:00Z'], resumed: '2026-01-01T20:00:00Z' }).r.err).toBe('')
  })
  it('a job neither carried nor run refuses', () => {
    refused(carried({ own: ['check', 'mod', 'image'] }).r, 2, /local-ci\/mobile has no status/)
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
    expect(w.gh()).toContain(
      `release edit ${TAG} --repo treynortetik-creator/talos --prerelease=false --latest --title Talos ${VERSION}`,
    )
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
