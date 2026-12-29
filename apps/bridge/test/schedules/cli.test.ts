// WP-S1 acceptance: `talos-app schedules`, `schedules adopt` (S3.7) and `schedules notify` (S7.4), against the real Chronos CLI.
import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ownProgram } from '@talos-app/testkit'
import { runCli } from '../../src/cli.ts'
import { startHarness } from '../helpers.ts'
import { ChronosBox, draft, MON_0700_EDT, REPO } from './chronos-box.ts'
import { longTimeouts } from './harness.ts'

longTimeouts()

const cleanup: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const f of cleanup.splice(0)) await f()
})

function cliIO(answers: string[] = []) {
  const out: string[] = []

  return {
    out,

    io: {
      out: (l: string) => out.push(l),
      err: (l: string) => out.push(l),
      prompt: async () => answers.shift() ?? 'n',
      sleep: async () => {},
      now: () => Date.now(),
    },
  }
}

/** A Chronos 0.2-style install: hand-written jobs, no approved records, Chronos's own session timers. */
function legacyBox() {
  const box = new ChronosBox(MON_0700_EDT)
  box.handWrite({
    id: 'morning-brief',
    name: 'Morning Brief',
    time: '07:30',
    prompt: 'Brief me.\nLine two.\n',
    in_session: true,
    headless: false,
  })
  box.handWrite({
    id: 'nightly-sync',
    name: 'Nightly Sync',
    time: '22:00',
    prompt: 'Sync the folder.\n',
    in_session: false,
  })
  cleanup.push(() => box.dispose())
  return box
}
// Discovery resolves symlinks. Give it an executable inside the isolated box, where its HOME and config live.
const env = (box: ChronosBox) => ({
  TALOS_APP_HOME: box.home,
  TALOS_TEST_ROOT: box.dir,
  TALOS_APP_CHRONOS_BIN: ownProgram(join(box.dir, 'test-chronos'), '#!/bin/sh\nexec "$(dirname "$0")/chronos" "$@"\n'),
  PATH: process.env.PATH,
  HOME: box.home,
})
const snapshot = (box: ChronosBox) =>
  box.api<{
    session_runner: string
    approval_required: boolean
    schedules: Array<{ id: string; today: string; changed_outside: boolean; runner: string }>
  }>(['snapshot'])

describe('talos-app schedules adopt (S3.7)', () => {
  test('approves one by one (y/N), then switches enforcement on: only the N answers are held', async () => {
    const box = legacyBox()
    const { io, out } = cliIO(['y', 'n'])
    expect(snapshot(box).session_runner).toBe('hook')
    expect(await runCli(['schedules', 'adopt'], io, env(box)), out.join('\n')).toBe(0)
    const s = snapshot(box)
    expect(s.session_runner).toBe('talos')
    expect(s.approval_required).toBe(true)
    expect(s.schedules.find((j) => j.id === 'morning-brief')?.today).not.toBe('held')
    expect(s.schedules.find((j) => j.id === 'nightly-sync')?.today).toBe('held')
  })

  test("lists a job's event triggers before asking to approve it, with no raw control character (#2395)", async () => {
    const box = new ChronosBox(MON_0700_EDT, undefined, join(REPO, 'apps', 'chronos'))
    cleanup.push(() => box.dispose())
    box.handWrite({
      id: 'nightly-sync',
      name: 'Nightly Sync',
      time: '22:00',
      prompt: 'Sync.\n\x1b[1A\x1b[2K',
      in_session: false,
    })
    const file = join(box.home, '.config', 'chronos', 'jobs.json')
    const jobs = JSON.parse(readFileSync(file, 'utf8')) as Array<Record<string, unknown>>
    ;(jobs[0] as Record<string, unknown>).triggers = [{ type: 'file', path: '/tmp/a\u{1b}[2J\nb' }, { type: 'webhook' }]
    writeFileSync(file, JSON.stringify(jobs))
    const { out, io } = cliIO(['n'])
    expect(await runCli(['schedules', 'adopt'], io, env(box)), out.join('\n')).toBe(0)
    expect(out.join('\n')).toContain('⟦U+001B⟧')
    expect(out.join('\n')).not.toContain('\x1b')
  })
})

describe('talos-app schedules notify (S7.4)', () => {
  test('posts to the thread of $CHRONOS_JOB over signed HTTP, with no session', async () => {
    const box = new ChronosBox(MON_0700_EDT)
    box.configure({ sessionRunner: 'talos', approvalRequired: true })
    box.create(draft())
    cleanup.push(() => box.dispose())
    const h = await startHarness({
      startBridge: false,
      env: { TALOS_APP_CHRONOS_BIN: box.bin, PATH: process.env.PATH ?? '' },
    })
    cleanup.push(() => h.stop())
    writeFileSync(
      join(h.home, 'schedules-meta.json'),
      JSON.stringify({
        adapter: 'chronos',
        jobs: { 'daily-digest': { thread_id: 'inbox' } },
        offers: {},
        inflight: {},
        runs: {},
        notified: {},
      }),
    )
    const base = { TALOS_APP_HOME: h.home, TALOS_APP_RELAY_URL: h.relay.httpUrl, PATH: process.env.PATH }
    const a = cliIO()
    expect(
      await runCli(['schedules', 'notify', 'Daily', 'Digest', 'is', 'waiting'], a.io, {
        ...base,
        CHRONOS_JOB: 'daily-digest',
      }),
    ).toBe(0)
    const f = await h.relay.expectFrame('reply', (r) => r.message.text === 'Daily Digest is waiting', {
      direction: 'from_bridge',
    })
    expect(f.message.thread_id).toBe('inbox')
  })
})
