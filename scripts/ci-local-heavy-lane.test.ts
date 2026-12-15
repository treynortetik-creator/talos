// The check and desktop jobs never run at the same time on one machine (the heavy lane lock, ci-local.sh lane_run): measured
// 2026-12-13, a release run that ran them together reached load 12-17 and eight timing tests failed; each passed when its lane ran
// alone. The jobs here are fakes that write start and end events to one file. Light jobs (mod, image) are never held back.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { noStatus, repo } from './ci-local-jobs-helpers'

const jobsFor = (ev: string, holdSeconds = 2) => `
ev() { echo "$1 $(perl -MTime::HiRes=time -e 'printf "%.3f", time')" >> "${ev}"; }
job_check() { ev "+check"; : > "$RESULTS/quiet-done"; sleep ${holdSeconds}; ev "-check"; }
job_desktop() { ev "+desktop"; sleep ${holdSeconds}; ev "-desktop"; }
job_mod() { ev "+mod"; sleep 1; ev "-mod"; }`

/** the events in file order; fails when a check and a desktop job were ever going at once */
function overlaps(ev: string): string[] {
  const active = new Set<string>()
  const bad: string[] = []
  // by the time each job wrote, not the order of the lines (two runs write one file)
  const rows = readFileSync(ev, 'utf8')
    .trim()
    .split('\n')
    .map((l, i) => ({ l, i, t: Number(l.split(' ')[1]) }))
    .sort((a, b) => a.t - b.t || a.i - b.i)
  for (const { l: line } of rows) {
    const tag = (line.split(' ')[0] ?? '').slice(1)
    if (line.startsWith('+')) {
      active.add(tag)
      if (active.has('check') && active.has('desktop')) bad.push(line)
    } else active.delete(tag)
  }
  return bad
}

/** a second run for another commit on the same machine: the same HOME (so the same locks), its own repository */
function second(jobs: string) {
  const r = repo(jobs)
  r.git(r.clone, 'commit', '--allow-empty', '-qm', `second run ${Math.random()}`)
  return r
}

describe('ci-local.sh heavy lane: in a release or --full run, check and desktop never run together', () => {
  it('both scheduled in one run: desktop starts after check has ended', async () => {
    const r = repo('')
    const ev = join(r.T, 'ev')
    r.inject(jobsFor(ev))
    const run = r.start([...noStatus, '--full', '--jobs', 'check,desktop'], { CI_SLOTS: '1' })
    expect(await run.done, run.out()).toBe(0)
    const lines = readFileSync(ev, 'utf8')
      .trim()
      .split('\n')
      .map((l) => l.split(' ')[0])
    expect(lines).toEqual(['+check', '-check', '+desktop', '-desktop'])
  })

  it('two runs started together on one machine: a check of one and a desktop of the other never overlap', async () => {
    const A = repo('')
    const ev = join(A.T, 'ev')
    const jobs = jobsFor(ev)
    A.inject(jobs)
    const B = second(jobs)
    const env = { CI_SLOTS: '2', CI_MAX_SUITES: '2', HOME: A.home }
    const ra = A.start([...noStatus, '--full', '--jobs', 'check,desktop'], env)
    const rb = B.start([...noStatus, '--full', '--jobs', 'check,desktop'], env)
    const [ca, cb] = await Promise.all([ra.done, rb.done])
    expect(ca, ra.out()).toBe(0)
    expect(cb, rb.out()).toBe(0)
    const all = readFileSync(ev, 'utf8').trim().split('\n')
    expect(all).toHaveLength(8) // both runs ran both jobs
    expect(overlaps(ev)).toEqual([])
  })

  it('light jobs are not held back: mod runs while check holds the lane, and only finishes if check has started', async () => {
    const r = repo(`
job_check() { touch "$HOME/check-up"; : > "$RESULTS/quiet-done"; for i in $(seq 1 400); do [ -f "$HOME/mod-done" ] && return 0; sleep 0.05; done; return 1; }
job_mod() { for i in $(seq 1 400); do [ -f "$HOME/check-up" ] && { touch "$HOME/mod-done"; return 0; }; sleep 0.05; done; return 1; }
job_image() { for i in $(seq 1 400); do [ -f "$HOME/check-up" ] && return 0; sleep 0.05; done; return 1; }`)
    r.allowRefused() // the image job's cleanup calls docker
    const run = r.start([...noStatus, '--full', '--jobs', 'check,mod,image'], { CI_SLOTS: '1' })
    expect(await run.done, run.out()).toBe(0)
  })

  it('a holder that is gone does not block: the lock is taken over, and the run says so', async () => {
    const r = repo(`job_check() { touch "$HOME/ran-check"; }`)
    const dead = spawnSync('bash', ['-c', 'echo $$'], { encoding: 'utf8' }).stdout.trim() // a pid that has exited
    const lock = join(r.home, '.cache/talos-ci/locks/heavy-lane')
    mkdirSync(lock, { recursive: true })
    writeFileSync(join(lock, 'owner'), `${dead}\nnever-started\nnonce-of-a-dead-run\n`)
    writeFileSync(join(lock, 'what'), 'desktop deadbee\n')
    const run = r.start([...noStatus, '--full', '--jobs', 'check'], { CI_SLOTS: '1' })
    expect(await run.done, run.out()).toBe(0)
    expect(existsSync(join(r.home, 'ran-check'))).toBe(true)
    expect(run.out()).toContain('took over heavy-lane')
    expect(existsSync(lock), 'released at the end').toBe(false)
  })

  it('a holder that lives holds the job back until CI_LANE_TIMEOUT: then the job is "not tested" with the reason (error status, the run exits 1), never a red', async () => {
    const r = repo(`job_desktop() { touch "$HOME/ran-desktop"; }`)
    const lock = join(r.home, '.cache/talos-ci/locks/heavy-lane')
    mkdirSync(lock, { recursive: true })
    writeFileSync(join(lock, 'owner'), `${process.pid}\n\nnonce-of-a-live-run\n`)
    writeFileSync(join(lock, 'what'), 'check 1234567\n')
    const run = r.start([...noStatus, '--full', '--jobs', 'desktop'], { CI_SLOTS: '1', CI_LANE_TIMEOUT: '2' })
    expect(await run.done, run.out()).toBe(1) // not tested: no other machine takes it over, so the run is not green (LANE-EXIT)
    expect(run.out()).toContain('FAILED: desktop')
    expect(existsSync(join(r.home, 'ran-desktop'))).toBe(false)
    expect(run.out()).toContain('check 1234567')
    expect(run.out()).toMatch(/✗ desktop \(.*\): not tested: the heavy lane was not had in 2s/)
    expect(r.log('desktop')).toContain('not tested: the heavy lane was not had in 2s (held by: check 1234567)')
    expect(r.log('desktop')).toContain('NOT RUN: the desktop job (the heavy lane was not had in time)')
    const results = join(r.home, '.cache/talos-ci/results')
    const stored = readdirSync(results).map((d) => readFileSync(join(results, d, 'desktop'), 'utf8').trim())
    expect(stored).toEqual(['refused']) // a rerun of the sha tests it again
    expect(existsSync(lock), 'a live holder keeps its lock').toBe(true)
  })

  it('a job that waited for the lane takes its turn (ci_fold_resume, which can wait on a gate) without holding the lane', async () => {
    // before (LANE-IDLE): the resume ran with the lane taken, so a job could hold the lane idle behind a gate
    const r = repo(`
eval "orig_$(declare -f ci_fold_resume)"
ci_fold_resume() { { [ -d "$LOCKS/heavy-lane" ] && echo held || echo free; } >> "$HOME/resume-lane"; orig_ci_fold_resume "$@"; }
job_check() { [ -d "$LOCKS/heavy-lane" ] && touch "$HOME/lane-held-in-job"; : > "$RESULTS/quiet-done"; }`)
    const lock = join(r.home, '.cache/talos-ci/locks/heavy-lane')
    mkdirSync(lock, { recursive: true })
    writeFileSync(join(lock, 'owner'), `${process.pid}\n\nnonce-of-a-live-run\n`)
    writeFileSync(join(lock, 'what'), 'desktop 1234567\n')
    const run = r.start([...noStatus, '--full', '--jobs', 'check'], {
      CI_SLOTS: '1',
      CI_LANE_TIMEOUT: '60',
      CI_POLL: '0.2',
    })
    await vi.waitUntil(() => run.out().includes('waits for the heavy lane'), { timeout: scaled(30_000), interval: 50 })
    rmSync(lock, { recursive: true, force: true }) // the holder lets go
    expect(await run.done, run.out()).toBe(0)
    const resumed = readFileSync(join(r.home, 'resume-lane'), 'utf8').trim().split('\n')
    expect(resumed.length).toBeGreaterThan(0)
    expect(
      resumed.every((l) => l === 'free'),
      resumed.join(','),
    ).toBe(true)
    expect(existsSync(join(r.home, 'lane-held-in-job')), 'the job still runs holding the lane').toBe(true)
    expect(existsSync(lock), 'released at the end').toBe(false)
  })

  it('a job group that dies in a live run lets go of the lane: the other job goes on', async () => {
    const r = repo(`
job_check() { : > "$RESULTS/quiet-done"; kill -9 0; sleep 30; }
job_desktop() { touch "$HOME/ran-desktop"; }`)
    const run = r.start([...noStatus, '--full', '--jobs', 'check,desktop'], { CI_SLOTS: '1', CI_LANE_TIMEOUT: '60' })
    expect(await run.done, run.out()).not.toBe(0) // check died without a result: red
    expect(existsSync(join(r.home, 'ran-desktop'))).toBe(true)
    expect(r.log('check')).toContain('the job died without a result')
  })

  it('a cancelled run (TERM) lets go of the lane', async () => {
    const r = repo(`job_check() { touch "$HOME/up"; sleep 60; }`)
    const lock = join(r.home, '.cache/talos-ci/locks/heavy-lane')
    const run = r.start([...noStatus, '--full', '--jobs', 'check'], { CI_SLOTS: '1' })
    await vi.waitUntil(() => existsSync(join(r.home, 'up')), { timeout: scaled(30_000), interval: 50 })
    expect(existsSync(lock)).toBe(true)
    run.child.kill('SIGTERM')
    await run.done
    expect(existsSync(lock)).toBe(false)
  })

  it('CI_RELEASE=1 alone (no --full) serializes them too', async () => {
    const r = repo('')
    const ev = join(r.T, 'ev')
    r.inject(jobsFor(ev))
    const run = r.start([...noStatus, '--jobs', 'check,desktop'], { CI_SLOTS: '1', CI_RELEASE: '1' })
    expect(await run.done, run.out()).toBe(0)
    expect(
      readFileSync(ev, 'utf8')
        .trim()
        .split('\n')
        .map((l) => l.split(' ')[0]),
    ).toEqual(['+check', '-check', '+desktop', '-desktop'])
  })

  it('a push-style run (no --full, no release): check and desktop overlap and no heavy-lane line is printed', async () => {
    const r = repo('')
    const ev = join(r.T, 'ev')
    r.inject(jobsFor(ev))
    const run = r.start([...noStatus, '--jobs', 'check,desktop'], { CI_SLOTS: '2' })
    expect(await run.done, run.out()).toBe(0)
    expect(overlaps(ev)).toHaveLength(1) // desktop began while check was still going: before the lane, as ever
    expect(run.out()).not.toContain('heavy lane')
    expect(existsSync(join(r.home, '.cache/talos-ci/locks/heavy-lane'))).toBe(false)
  })

  it('a push-style run never blocks on a lane that a live holder has: it neither waits nor touches the lock', async () => {
    const r = repo(`job_check() { touch "$HOME/ran-check"; }`)
    const lock = join(r.home, '.cache/talos-ci/locks/heavy-lane')
    mkdirSync(lock, { recursive: true })
    writeFileSync(join(lock, 'owner'), `${process.pid}\n\nnonce-of-a-live-run\n`)
    writeFileSync(join(lock, 'what'), 'desktop 1234567\n')
    const run = r.start([...noStatus, '--jobs', 'check'], { CI_SLOTS: '1', CI_LANE_TIMEOUT: '2' })
    expect(await run.done, run.out()).toBe(0)
    expect(existsSync(join(r.home, 'ran-check'))).toBe(true)
    expect(existsSync(lock)).toBe(true)
  })
})
