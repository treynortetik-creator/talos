// WP-S1 acceptance: discovery, the read path, single-flight, timeouts and queues, "no scheduler", headless thread.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ScheduleSnapshot } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { startHarness } from '../helpers.ts'
import {
  ChronosBox,
  draft,
  longTimeouts,
  MON_0700_EDT,
  type Req,
  type SchedHarness,
  startSched,
  waitFor,
} from './harness.ts'

setDefaultTimeout(t(20_000))

longTimeouts()

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

const emptyHome = () => mkdtempSync(join(tmpdir(), 'talos-nohome-'))

async function snapshotOf(x: SchedHarness) {
  const f = await x.app.listSchedules()
  const s = await x.app.expectFrame('schedules.snapshot', (r) => r.request_id === (f as unknown as Req).request_id, {
    answerTo: f,
    direction: 'in',
    timeoutMs: 10_000,
  })
  return { frame: f, snapshot: ScheduleSnapshot.parse(s.snapshot) }
}

/** A `chronos` that counts every call in `calls.log`, optionally hangs one api verb, then runs the real one. */
function wrapBin(box: ChronosBox, opts: { hang?: string; fail?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'talos-wrapbin-'))
  const log = join(dir, 'calls.log')
  const bin = join(dir, 'chronos')
  writeFileSync(
    bin,
    `#!/bin/sh\necho "$@" >> '${log}'\n${opts.hang ? `if [ "$1" = api ] && [ "$2" = ${opts.hang} ]; then exec sleep 30; fi\n` : ''}${opts.fail ? `if [ "$1" = api ] && [ "$2" = ${opts.fail} ]; then echo '{"error":{"code":"registry_unreadable","message":"no","fields":[]}}'; exit 0; fi\n` : ''}exec '${box.bin}' "$@"\n`,
  )
  chmodSync(bin, 0o755)
  const calls = (verb: string) =>
    (() => {
      try {
        return readFileSync(log, 'utf8').split('\n')
      } catch {
        return []
      }
    })().filter((l) => l.startsWith(`api ${verb}`)).length
  return { bin, calls }
}

describe('discovery (S1.4)', () => {
  test('nothing found: not_installed, and the tools answer the S1.6 text', async () => {
    h = await startHarness({
      env: { HOME: emptyHome(), PATH: '/nonexistent', TALOS_APP_CHRONOS_AUTODISCOVER: 'on' },
    }).then((x) => x as SchedHarness)
    const f = await h.app.listSchedules()
    const s = await h.app.expectFrame('schedules.snapshot', (r) => r.request_id === (f as unknown as Req).request_id, {
      answerTo: f,
      direction: 'in',
    })
    const snap = ScheduleSnapshot.parse(s.snapshot)
    expect(snap.health.state).toBe('not_installed')
    expect(snap.health.issues.map((i) => i.code)).toContain('not_installed')
    const list = await h.bridge.callTool('schedules_list', {})
    expect(list.content[0]?.text).toBe(
      "No scheduler is installed on this Mac. It comes with Talos, so Talos did not finish installing it. Tell the owner to choose Report a bug in Talos so it can be fixed. Don't create cron, launchd or in-session timer jobs yourself.",
    )
    const propose = await h.bridge.callTool('schedule_propose', {
      op: 'create',
      thread_id: 'general',
      reason: 'x',
      name: 'x',
      prompt: 'x',
      when: { type: 'daily', time: '07:30' },
    })
    expect(propose.isError).toBe(true)
    expect(propose.content[0]?.text).toContain('No scheduler is installed')
  })
})

describe('read path (S3.1)', () => {
  test('a signed schedules.list answers ack{ref} (no seq) and a snapshot whose when_text equals `chronos list`', async () => {
    h = await startSched({
      real: true,
      jobs: [
        draft(),
        draft({ id: 'weekday-brief', name: 'Weekday Brief', when: { type: 'weekdays', time: '08:15' } }),
        draft({ id: 'one-time', name: 'One Time', when: { type: 'once', at: '2026-10-09T10:00' } }),
      ],
    })
    const f = await h.app.listSchedules()
    const ack = await h.app.expectFrame('ack', (a) => a.ref === f.id, { direction: 'in' })
    expect(ack.seq).toBeUndefined()
    const s = await h.app.expectFrame('schedules.snapshot', (r) => r.request_id === (f as unknown as Req).request_id, {
      answerTo: f,
      direction: 'in',
    })
    const snap = ScheduleSnapshot.parse(s.snapshot)
    expect(snap.protocol).toBe(1)
    expect(snap.health.state).toBe('ok')
    expect(snap.health.session_runner).toBe('talos')
    expect(snap.schedules.map((x) => x.id).sort()).toEqual(['daily-digest', 'one-time', 'weekday-brief'])
    for (const j of snap.schedules) expect(j.when_text).toBe(h.box.listedWhenText(j.id))
    // the S1.4 row: the host label is a sanitized, non-empty name
    expect(snap.health.host_label.length).toBeGreaterThan(0)
  })

  test('an unreadable row is one entry plus an issue, not a dead list', async () => {
    h = await startSched({ real: true, jobs: [draft()] })
    const jobsFile = join(h.box.home, '.config', 'chronos', 'jobs.json')
    const raw = JSON.parse(readFileSync(jobsFile, 'utf8')) as { jobs?: unknown[] } | unknown[]
    const list = (Array.isArray(raw) ? raw : (raw.jobs ?? [])) as Array<Record<string, unknown>>
    list.push({
      id: 'broken-one',
      name: 'Broken',
      time: '99:99',
      days: 'daily',
      catchup_min: 60,
      enabled: true,
      in_session: true,
      headless: false,
    })
    writeFileSync(jobsFile, JSON.stringify(Array.isArray(raw) ? list : { ...raw, jobs: list }))
    await h.advance(2_100) // past the 2 s single-flight window
    const { snapshot } = await snapshotOf(h)
    expect(snapshot.schedules.map((s) => s.id)).toContain('daily-digest')
    expect(snapshot.unreadable.map((u) => u.id)).toContain('broken-one')
    expect(snapshot.health.issues.map((i) => i.code)).toContain('registry_unreadable')
    // a full answer: the app may take a problem it does not name for gone (#2085, canSayGone in the app's logic.ts)
    expect(snapshot.health.headless).not.toBe('unknown')
  })
})

describe('timeouts and queues (S2.4, S3.1)', () => {
  test('an adapter call that hangs past its timeout is adapter_timeout, and chat is not delayed', async () => {
    const box = new ChronosBox(MON_0700_EDT)
    box.configure({ sessionRunner: 'talos', approvalRequired: true })
    box.create(draft())
    // discovery (api version) is quick; the snapshot call hangs
    const w = wrapBin(box, { hang: 'snapshot' })
    h = await startSched({
      box,
      env: { TALOS_APP_CHRONOS_BIN: w.bin, TALOS_APP_SCHEDULER_TIMEOUT_S: '1' },
    })
    const t0 = Date.now()
    const f = await h.app.listSchedules() // sits on the schedule queue for ~1 s
    // a chat message meanwhile: the round trip to the agent is not behind the hung adapter call
    const sent = await h.app.sendMessage('general', 'are you there')
    await waitFor(
      () => h?.notes.some((n) => n.content.includes('are you there')) ?? false,
      3000,
      'the chat notification',
    )
    const delay = Date.now() - t0
    expect(delay).toBeLessThan(900)
    expect(sent.id).toBeDefined()
    const s = await h.app.expectFrame('schedules.snapshot', (r) => r.request_id === (f as unknown as Req).request_id, {
      answerTo: f,
      direction: 'in',
      timeoutMs: 10_000,
    })
    const snap = ScheduleSnapshot.parse(s.snapshot)
    expect(snap.health.state).toBe('stuck')
    expect(snap.health.issues.map((i) => i.code)).toContain('adapter_timeout')
  })
})

void mkdirSync
