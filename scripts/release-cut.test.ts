// gate-reads: scripts/release-cut.sh scripts/release-carry.sh scripts/release-cut-world.ts scripts/leftover-check.sh scripts/check-no-personal.sh scripts/denylist.generic.txt scripts/export-public.sh scripts/*noci* apps/desktop/scripts/*noci* apps/desktop/scripts/make-dmg.sh apps/desktop/scripts/release-app.sh apps/desktop/scripts/release-notarize.sh scripts/release-jobs.sh scripts/private-list.sh scripts/gate/side-by-side.sh scripts/ci-runner/green.sh scripts/publish-public.sh
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cleanupBases, FIVE, makeWorld, TAG, VERSION, type World } from './release-cut-world.ts'

const made: World[] = []
const world = (o?: Parameters<typeof makeWorld>[0]) => {
  const w = makeWorld(o)
  made.push(w)
  return w
}
afterAll(() => {
  for (const w of made.splice(0)) w.cleanup()
  cleanupBases()
})
const count = (text: string, needle: string) => text.split('\n').filter((l) => l.includes(needle)).length
const refused = (r: { status: number | null; lines: string[] }, step: number, why: RegExp) => {
  expect(r.status).toBe(1)
  expect(r.lines[0]).toMatch(new RegExp(`^release-cut: step ${step}: `))
  expect(r.lines[0]).toMatch(why)
}

it('the real snapshot script and a build beside the checks: the pass is read once the run ended, and the log hides the secret', async () => {
  const w = world()
  w.wr('real')
  w.wr('wait-polls', '3')
  const r = await w.cut()
  expect(r.err).toBe('')
  expect(r.status).toBe(0)
  const buildLog = readFileSync(join(w.marks, `release-${VERSION}/build.log`), 'utf8')
  expect(r.out + w.gh() + w.calls() + buildLog).not.toContain('identity-name') // TALOS_RELEASE_SIGN_ID
  expect(buildLog).toContain('[hidden]')
  expect(readFileSync(w.markerFile('2.run'), 'utf8')).toContain('run=555')
})

describe('the private work folder', () => {
  it('R1-1: a symlinked marker is refused', async () => {
    const w = world()
    const sd = join(w.marks, `release-${VERSION}`)
    mkdirSync(sd, { mode: 0o700 })
    writeFileSync(join(w.dir, 'forged'), `${w.sha}\n`)
    symlinkSync(join(w.dir, 'forged'), join(sd, 'step-1.done'))
    refused(await w.cut(), 0, /marker step-1\.done is a symlink or not a plain file/)
    expect(w.gh()).not.toContain('workflow run')
  })
})

describe('step 1: preflight', () => {
  it('notes with a home path refuse', async () => {
    const w2 = world()
    writeFileSync(w2.notes, `Fixes for ${'/Us' + 'ers/someone/talos'}\n`)
    refused(await w2.cut(), 1, /notes file did not pass the personal-data check/)
  })
})

describe('step 2: the release run', () => {
  it('a required job with no status refuses, and the list is the one ci-local --print-jobs gives (six with nyx)', async () => {
    const w = world({ jobs: [...FIVE, 'nyx'] })
    w.setStatuses(FIVE)
    refused(await w.cut(), 2, /local-ci\/nyx has no status on \w+ \(required: check,mod,image,desktop,mobile,nyx\)/)
  })
  it('leaves nothing public or signed if CI fails after both Apple approvals', async () => {
    const w = world()
    w.wr('apple')
    w.wr('after-apple')
    w.wr('conclusion', 'failure')
    refused(await w.cut(), 2, /ended failure/)
    expect(existsSync(join(w.state, 'apple-done'))).toBe(true)
    refused(await w.cut(), 2, /ended failure/)
    expect(count(w.gh(), 'workflow run')).toBe(1)
    expect(existsSync(w.out)).toBe(false)
    expect(() => w.pubRef(`refs/tags/${TAG}`)).toThrow()
    expect(w.calls()).not.toContain('release-publish')
  })
  it('rejects a pass on this sha from another run', async () => {
    const w = world()
    const runs = join(w.state, 'runs.json')
    writeFileSync(runs, readFileSync(runs, 'utf8').replace('"databaseId":555', '"databaseId":556'))
    refused(await w.cut(), 2, /release run 556/)
    expect(() => w.pubRef(`refs/tags/${TAG}`)).toThrow()
  })
})

describe('steps 3 and 4', () => {
  // one machine for these cases: steps 1 to 3 are done once, each case publishes anew
  describe('anything wrong with what was published refuses, and writes no verify marker', () => {
    let machine: World | undefined
    const cases: Array<[string, string, RegExp]> = [
      ['download.zip', 'other bytes', /downloaded zip is not the zip that was built/],
      ['publish-no-dmg', '', /missing Talos-Intel.dmg/],
      ['Talos-Intel.dmg', 'other bytes', /downloaded Talos-Intel.dmg .*universal/],
      ['publish-no-universal', '', /missing Talos-1.2.3-universal.dmg/],
      ['spctl-fails', '', /Gatekeeper does not accept the app/],
      ['app-does-not-start', '', /downloaded app does not start .*Library not loaded/],
    ]
    it.each(cases)('%s', async (file, text, why) => {
      machine ??= world()
      const w = machine
      w.wr(file, text)
      const r = await w.cut()
      rmSync(join(w.state, file))
      rmSync(w.markerFile('4.published'), { force: true })
      w.wr('feed', '1.2.2')
      refused(r, 4, why)
      expect(w.markers()).toBe('')
    })
  })
})

describe('resume', () => {
  it('resumes each interrupted job, never repeating a dispatch, finished snapshot, build or upload', async () => {
    const w = world()
    w.wr('apple')
    w.wr('block')
    w.wr('after-apple')
    for (const name of ['snapshot', 'build', 'arm64', 'universal', 'ci']) {
      w.wr(`kill-${name}`)
      expect((await w.cut()).status, name).toBe(1)
      expect(existsSync(join(w.state, `kill-${name}`))).toBe(false)
      expect(() => w.pubRef(`refs/tags/${TAG}`)).toThrow()
    }
    w.wr('publish-fails')
    refused(await w.cut(), 4, /release-publish\.sh --rc refused/)
    rmSync(join(w.state, 'publish-fails'))
    expect((await w.cut()).status).toBe(0)
    for (const arch of ['arm64', 'universal']) expect(count(w.calls(), `submit ${arch}`)).toBe(1)
    expect(count(w.gh(), 'workflow run')).toBe(1)
    expect(count(w.calls(), 'publish-public')).toBe(2)
    expect(count(w.calls(), 'release-app public')).toBe(4)
    expect(w.markers()).toContain(w.sha)
  })
  it('stops before tagging when Apple rejects one disk image', async () => {
    const w = world()
    w.wr('apple')
    w.wr('reject-universal')
    refused(await w.cut(), 4, /universal.*disk-image/)
    expect(() => w.pubRef(`refs/tags/${TAG}`)).toThrow()
    expect(w.calls()).not.toContain('release-publish')
  })
  it('a rerun with the statuses gone bad refuses at step 2 even though step 2 had a marker', async () => {
    const w = world()
    w.wr('relay-image-fails')
    expect((await w.cut()).status).toBe(1)
    w.setStatuses(FIVE, { mod: ['success', 'skipped: no mod inputs changed since abc1234'] })
    refused(await w.cut(), 2, /a release skips nothing/)
  })
})

describe('promote', () => {
  const cutThenPromote = async () => {
    const w = world()
    expect((await w.cut()).status).toBe(0)
    return w
  }
  it('promote-without-verify-refuses: no step 4 marker, or one for another sha, refuses', async () => {
    const w = world()
    refused(await w.promote(), 5, /no verify marker for/)
    expect(w.gh()).not.toContain('release edit')
    const dir = join(w.marks, `release-${VERSION}`)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, 'step-4.done'), `${'b'.repeat(40)}\n`)
    refused(await w.promote(), 0, /marker step-4\.done is for bbbbbbb/)
  })
  it('makes the release the latest, confirms the relay :stable digest, and fast-forwards public main to the tag commit', async () => {
    const w = await cutThenPromote()
    const pubSha = w.pubRef(`refs/tags/${TAG}`)
    const r = await w.promote()
    expect(r.err).toBe('')
    expect(r.status).toBe(0)
    expect(w.gh()).toContain(
      `release edit ${TAG} --repo treynortetik-creator/talos --prerelease=false --latest --title Talos ${VERSION}`,
    )
    expect(w.curl()).toContain('/manifests/stable')
    expect(w.pubRef('refs/heads/main')).toBe(pubSha)
    expect(readFileSync(w.markerFile('5.done'), 'utf8')).toContain(w.sha)
  })
})
