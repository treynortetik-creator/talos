// The deaf-thread alarm on the Linux supervisor (issue 2105): a thread owed a pointer that the key guard refuses for a deaf reason,
// tick after tick, is told once, flagged Needs you (the router then falls back to Main at once), listed in deaf-threads.json, and
// told again when typing works. Plain tests (no golden trace), on the lifecycle harness and a fake host that refuses keys.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  CLAIM_DEADLINE_MS,
  DEAF_THREADS_FILE,
  DeafThreadsFile,
  NEEDS_YOU_UNTYPEABLE,
  readWorkersFile,
  WORKER_TIMING,
  type WorkersReadT,
} from '@talos-app/protocol'
import { deafThreadChecks } from '../../src/doctor-deaf.ts'
import { readDeafThreads, recordMainHandled } from '../../src/router/deaf.ts'
import { HubLiveNotes, reachThread } from '../../src/router/reach.ts'
import { NOTICE_FALLBACK_THREAD } from '../../src/supervisor/notices.ts'
import { parseCapture } from '../../src/supervisor/tmux-commands.ts'
import { PYTHON_RULES } from '../../src/supervisor/worker-hook.ts'
import { workersJsonPath, writeWake } from '../../src/worker/files.ts'
import { DEAF_ALERT_RETRY_S } from '../../src/worker-lifecycle/deaf-notices.ts'
import { engineOf } from '../../src/worker-lifecycle/testing.ts'
import { lines } from '../../src/worker-lifecycle/worker-notices.ts'
import type { WorkerRuntime } from '../../src/worker-lifecycle/worker-types.ts'
import { cleanupHomes, live, setup, TRIP } from './harness.ts'
import { discardTraces } from './trace.ts'

const savedRules = { ...PYTHON_RULES }
beforeEach(() => Object.assign(PYTHON_RULES, { preferredDir: null, trustedOwner: process.getuid?.() ?? 0 }))
afterEach(() => {
  Object.assign(PYTHON_RULES, savedRules)
  discardTraces()
  cleanupHomes()
})

const NAMED = [{ ...TRIP, name: 'Trip' }]
const FIX = join(import.meta.dir, '../../../desktop/Tests/Fixtures')
const cap = (dir: string, name: string) => parseCapture(readFileSync(join(FIX, dir, `${name}.txt`), 'utf8'))
const BASH = cap('real-2.1.318', 'bash-permission')
const TRUST = cap('real-2.1.319/needs-you-capture', '01-trust-first')
type X = ReturnType<typeof setup>
const wake = (x: X) =>
  writeWake(x.home, {
    v: 1,
    thread_id: 'trip',
    message_ids: ['m_01HZZZZZZZZZZZZZZZZZZZZZZZ'],
    at: new Date(x.wall()).toISOString(),
    reason: 'message',
    action: 'pointer',
  })
const refuse = (x: X, why: string) => {
  const h = x.host()
  h.sendText = async () => 'refused' as const
  h.lastKeyRefusal = () => ({ why, row: '⏺ Update installed · Restart to update' })
  deafPane(x, why)
}
/** Rows on the fake pane that the real look reads as deaf: a row under the box, or no box at all. */
const deafPane = (x: X, why: string) => {
  const h = x.host()
  if (why === 'row_under_box') h.status = '⏺ Buy $50 of credits'
  else if (why === 'no_input_box') h.screen = ['some output', 'and more output']
}
/** Typing works again: the key goes through and the screen reads fine. */
const heal = (x: X) => {
  const h = x.host()
  delete (h as { sendText?: unknown }).sendText
  h.lastKeyRefusal = () => null
  h.status = ''
  h.screen = null
}
/** What the stuck thread itself was told (the owner's alert goes to the default thread, not here). */
const said = (x: X) => x.posts.filter((p) => p[0] === 'trip').map((p) => p[1])
const ticks = async (x: X, n: number) => {
  for (let i = 0; i < n; i++) await x.tick()
}
const entry = (x: X) =>
  JSON.parse(readFileSync(workersJsonPath(x.home), 'utf8')).threads.trip as Record<string, unknown>
const deafPath = (x: X) => join(x.home, DEAF_THREADS_FILE)
const deafFile = (x: X) => DeafThreadsFile.parse(JSON.parse(readFileSync(deafPath(x), 'utf8')))
const DEAF_LINE =
  'The "Trip" thread has something on its screen Talos doesn\'t recognise, so Talos can\'t send it messages right now. Restarting it usually fixes this and keeps the conversation. Restart is in this thread\'s settings, under "Its own agent". If it stays that way, your messages wait for it. You can have Main take them from the card.'

describe('the deaf-thread alarm, fed by the key guard', () => {
  it('a pointer refused for a deaf reason: one line, needs_you, the file, the router falls back; then typing works: all undone, one back line', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    refuse(x, 'row_under_box')
    wake(x)
    await ticks(x, 40)
    expect(said(x)).toEqual([]) // not yet: 45 refused ticks
    expect(entry(x).needs_you).toBeUndefined()
    await ticks(x, 15)
    expect(said(x)).toEqual([DEAF_LINE])
    expect(entry(x).needs_you).toMatchObject({ kind: NEEDS_YOU_UNTYPEABLE })
    // the file: valid, 0600, read back by the bridge's own reader and by doctor
    const f = deafFile(x)
    expect(Object.keys(f.threads)).toEqual(['trip'])
    expect(f.threads.trip?.refusals_1h).toBeGreaterThan(40)
    expect(statSync(deafPath(x)).mode & 0o777).toBe(0o600)
    expect(readDeafThreads(x.home, x.wall()).map((d) => d.thread)).toEqual(['trip'])
    expect(x.audit.filter(([e, f]) => e === 'deaf_thread' && f?.step === 'notice')).toHaveLength(1)
    expect(x.audit.filter(([e, f]) => e === 'deaf_thread' && f?.step === 'needs_you')).toHaveLength(1)
    // the router: the flagged entry falls back at once
    const file = readWorkersFile(readFileSync(workersJsonPath(x.home), 'utf8')) as WorkersReadT
    const d = reachThread(
      {
        ctx: { clock: { now: () => x.wall() } } as never,
        file,
        hears: true,
        governor: () => ({}) as never,
        notes: new HubLiveNotes(),
      },
      'trip',
    )
    expect(d).toMatchObject({ to: 'fallback', why: 'deaf_thread_flagged' })
    // more refused ticks say nothing more; doctor warns once the thread has been listed past the notice wait
    await ticks(x, 70)
    expect(said(x)).toHaveLength(1)
    expect(deafThreadChecks(x.home, x.wall()).map((c) => c.name)).toEqual(['thread trip'])
    // Main handled two messages meanwhile, then typing works again
    recordMainHandled(x.home, 'trip', 'message', x.wall())
    recordMainHandled(x.home, 'trip', 'message', x.wall())
    heal(x)
    await ticks(x, 3)
    expect(entry(x).needs_you).toBeUndefined()
    expect(said(x)).toEqual([
      DEAF_LINE,
      'Talos can message the "Trip" thread again. Main handled 2 messages while this thread couldn\'t be reached.',
    ])
    expect(Object.keys(deafFile(x).threads)).toEqual([])
    expect(x.audit.filter(([e, f]) => e === 'deaf_thread' && f?.step === 'recovered')).toHaveLength(1)
  })

  it('the pane exiting ends the run, and the back line waits for a next pane that reads fine', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    refuse(x, 'row_under_box')
    wake(x)
    await ticks(x, 50)
    expect(entry(x).needs_you).toMatchObject({ kind: NEEDS_YOU_UNTYPEABLE })
    x.host().exit(0)
    await ticks(x, 3)
    expect(x.m.workers.get('trip')?.notes.deaf.noticed).toBe(false)
    expect(Object.keys(deafFile(x).threads)).toEqual([])
    expect(said(x)).toEqual([DEAF_LINE]) // no pane: nothing yet says typing is back
    heal(x)
    await x.m.start('trip')
    x.ready()
    await ticks(x, 4)
    expect(said(x)).toEqual([DEAF_LINE, 'Talos can message the "Trip" thread again.'])
  })

  it('the pane exits and the next one is deaf too: no back line', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    refuse(x, 'row_under_box')
    wake(x)
    await ticks(x, 50)
    x.host().exit(0)
    await ticks(x, 3)
    await x.m.start('trip')
    x.ready()
    await ticks(x, 12)
    expect(said(x)).toEqual([DEAF_LINE])
  })

  it('the flag outlives the owed pointer: a pane that reads fine for 10 s ends the run (the screen look)', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    refuse(x, 'row_under_box')
    wake(x)
    await ticks(x, 50)
    expect(entry(x).needs_you).toMatchObject({ kind: NEEDS_YOU_UNTYPEABLE })
    // the claim deadline passes: the message has gone to Main and no pointer is owed any more
    await x.tick(CLAIM_DEADLINE_MS / 1000 + 5)
    await ticks(x, 3)
    expect(x.m.workers.get('trip')?.owed.pending).toBe(false)
    heal(x)
    await ticks(x, 5)
    expect(entry(x).needs_you).toMatchObject({ kind: NEEDS_YOU_UNTYPEABLE }) // not yet: a clear stretch of 10 s
    await ticks(x, 10)
    expect(entry(x).needs_you).toBeUndefined()
    expect(Object.keys(deafFile(x).threads)).toEqual([])
    expect(said(x)).toEqual([DEAF_LINE, 'Talos can message the "Trip" thread again.'])
  })

  it('a look that cannot say (a dialog, a draft) neither ends nor feeds the run', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    refuse(x, 'row_under_box')
    wake(x)
    await ticks(x, 50)
    await x.tick(CLAIM_DEADLINE_MS / 1000 + 5)
    x.host().screen = BASH // the pane is on a permission prompt: the look says nothing
    await ticks(x, 30)
    // the run is neither ended nor fed: still on, and no recovery was said
    expect(x.m.workers.get('trip')?.notes.deaf.sinceWall).not.toBeNull()
    expect(x.audit.filter(([e, f]) => e === 'deaf_thread' && f?.step === 'recovered')).toEqual([])
  })

  it('a refusal for a reason that is not the screen’s (a draft, a prompt) starts no run', async () => {
    for (const why of ['box_not_empty', 'prompt_on_pane']) {
      const x = setup({ threads: NAMED })
      await live(x)
      refuse(x, why)
      wake(x)
      await ticks(x, 70)
      expect(said(x)).toEqual([])
      expect(entry(x).needs_you).toBeUndefined()
      expect(x.m.workers.get('trip')?.notes.deaf.refusedStreak).toBe(0)
      expect(existsSync(deafPath(x))).toBe(false)
      expect(x.audit.filter(([e]) => e === 'deaf_thread')).toEqual([])
    }
  })

  it('a deaf file that cannot be written is one audit line, and the supervisor goes on', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    const { mkdirSync } = await import('node:fs')
    mkdirSync(deafPath(x)) // a folder where the file goes: the rename fails
    refuse(x, 'row_under_box')
    wake(x)
    await ticks(x, 50)
    expect(entry(x).needs_you).toMatchObject({ kind: NEEDS_YOU_UNTYPEABLE })
    const failed = x.audit.filter(([e]) => e === 'deaf_file_not_written').length
    expect(failed).toBeGreaterThanOrEqual(1)
    expect(failed).toBeLessThanOrEqual(5) // 50 ticks, one try per 15 s: not one per tick
  })
})

describe('the flag is the deaf watch’s own', () => {
  it('a settled screen with no dialog does not clear needs_you while the thread is deaf (noteScreen guard)', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    refuse(x, 'row_under_box')
    wake(x)
    await ticks(x, 50)
    // many looks of a settled, dialog-free screen (a deaf screen is one): the flag stands
    await ticks(x, 30)
    expect(entry(x).needs_you).toMatchObject({ kind: NEEDS_YOU_UNTYPEABLE })
  })

  it('recovery leaves another flag exactly as it was', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    const w = x.m.workers.get('trip')
    if (!w) throw new Error('no worker')
    w.notes.needsYou = 'trust this folder'
    w.notes.needsYouAt = '2026-11-10T12:00:00.000Z'
    engineOf(x.lifecycle).notices.deaf.steps('trip', w.notes, [{ kind: 'recovered', sinceWall: 1 }])
    expect(w.notes.needsYou).toBe('trust this folder')
    expect(w.notes.needsYouAt).toBe('2026-11-10T12:00:00.000Z')
  })

  it('a dialog’s flag is not overwritten when the run reaches needs-you; the deaf flag follows when the dialog clears', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    const w = x.m.workers.get('trip')
    if (!w) throw new Error('no worker')
    w.notes.needsYou = 'trust this folder'
    engineOf(x.lifecycle).notices.deaf.steps('trip', w.notes, [{ kind: 'needsYou' }])
    expect(w.notes.needsYou).toBe('trust this folder')
  })

  it('a flagged run, a dialog takes the flag and clears: the deaf flag is back while the run lasts', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    refuse(x, 'row_under_box')
    wake(x)
    await ticks(x, 50)
    const w = x.m.workers.get('trip')
    if (!w) throw new Error('no worker')
    w.notes.needsYou = 'trust this folder' // a dialog came and took the field; the settled screen says it is gone
    await ticks(x, 12)
    expect(entry(x).needs_you).toMatchObject({ kind: NEEDS_YOU_UNTYPEABLE })
    expect(x.audit.filter(([e, f]) => e === 'deaf_thread' && f?.step === 'needs_you').length).toBe(2)
  })

  it('two runs inside the debounce window: one notice and one back line in all', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    refuse(x, 'row_under_box')
    wake(x)
    await ticks(x, 50)
    heal(x)
    await ticks(x, 4)
    expect(said(x)).toHaveLength(2)
    refuse(x, 'row_under_box')
    writeWake(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: ['m_01HZZZZZZZZZZZZZZZZZZZZZZY'],
      at: new Date(x.wall()).toISOString(),
      reason: 'message',
      action: 'pointer',
    })
    await ticks(x, 70) // the second run is told nothing (the debounce holds its notice back) and flagged
    expect(entry(x).needs_you).toMatchObject({ kind: NEEDS_YOU_UNTYPEABLE })
    heal(x)
    await ticks(x, 4)
    expect(said(x)).toHaveLength(2) // no second notice, no second back line
    expect(entry(x).needs_you).toBeUndefined()
  })

  it('the file is rewritten on the monotonic clock: a wall clock set back an hour does not stop it', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    refuse(x, 'row_under_box')
    wake(x)
    await ticks(x, 50)
    const before = deafFile(x).at
    x.jumpWall(-3_600_000)
    await ticks(x, 20) // more than DEAF_FILE_WRITE_MS
    expect(deafFile(x).at).toBeLessThan(before)
  })
})

describe('the words', () => {
  it('the deaf line and the back line match the Mac word for word, the name quoted as data', () => {
    expect(lines.deaf('Trip', 'trip')).toBe(DEAF_LINE)
    expect(lines.deaf('  ', 'trip')).toContain('The "trip" thread')
    expect(lines.deaf('A "b" c', 'x')).toContain('The "A \'b\' c" thread')
    const none = { message: 0, run: 0, card: 0 }
    expect(lines.deafBack('Trip', 'trip', none)).toBe('Talos can message the "Trip" thread again.')
    expect(lines.deafBack('Trip', 'trip', { message: 1, run: 0, card: 0 })).toBe(
      'Talos can message the "Trip" thread again. Main handled 1 message while this thread couldn\'t be reached.',
    )
    expect(lines.deafBack('Trip', 'trip', { message: 2, run: 1, card: 3 })).toBe(
      'Talos can message the "Trip" thread again. Main handled 2 messages, 1 scheduled run and 3 card taps while this thread couldn\'t be reached.',
    )
  })
})

describe('what is never read as deaf: a dialog, a prompt, a busy turn, the owner’s typing', () => {
  /** A run that has begun (a few refused ticks) whose owed pointer is then gone past its deadline, with typing healthy again. */
  const begun = async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    refuse(x, 'row_under_box')
    wake(x)
    await ticks(x, 5)
    await x.tick(CLAIM_DEADLINE_MS / 1000 + 5)
    heal(x)
    expect(x.m.workers.get('trip')?.owed.pending).toBe(false)
    expect(x.m.workers.get('trip')?.notes.deaf.sinceWall).not.toBeNull()
    return x
  }
  const notDeaf = (x: X) => {
    expect(said(x)).toEqual([])
    expect(x.audit.filter(([e]) => e === 'deaf_thread')).toEqual([])
    expect(x.m.workers.get('trip')?.notes.deaf.noticed).toBe(false)
  }

  for (const [name, rows] of [
    ['a permission prompt', BASH],
    ['the trust dialog', TRUST],
  ] as const) {
    it(`${name} on the pane builds no deaf time, no notice and no needs-you; the answered pane then recovers`, async () => {
      const x = await begun()
      x.host().screen = rows
      await ticks(x, 90) // far past the notice wait
      const w = x.m.workers.get('trip')
      expect(w?.notes.deaf.observed ?? 0).toBeLessThan(30)
      expect(said(x).filter((t) => t.includes("doesn't recognise"))).toEqual([])
      expect(x.audit.filter(([e, f]) => e === 'deaf_thread' && f?.step !== 'recovered')).toEqual([])
      // the owner answered: a clean empty box, ten seconds of it, and the run is over
      x.host().screen = null
      await ticks(x, 30) // the dialog's own flag settles away first (5 s), then ten clear seconds
      expect(w?.notes.deaf.sinceWall).toBeNull()
    })
  }

  it('a busy turn with no input box for over a minute: no notice', async () => {
    const x = await begun()
    const h = x.host()
    h.screen = ['⏺ Running the tests…', '  ⎿  output scrolling by']
    h.lastOutputAt = async () => x.wall() // the pane draws every second: a turn is running
    await ticks(x, 90)
    expect(x.m.state('trip')).toBe('busy')
    notDeaf(x)
  })

  it('the same pane, not busy, during an active run: deaf time builds and it is told', async () => {
    const x = await begun()
    x.host().screen = ['some output', 'and more output']
    await ticks(x, 90)
    expect(x.m.state('trip')).toBe('live')
    expect(said(x)).toEqual([DEAF_LINE])
  })

  it('the owner typing in an attached window: no deaf time', async () => {
    const x = await begun()
    const h = x.host()
    h.screen = ['some output', 'and more output']
    const typing = async () => [x.wall()] // a client typed a moment ago, every look
    h.clientActivities = typing
    await ticks(x, 90)
    notDeaf(x)
  })
})

describe('the owner’s alert at Needs you', () => {
  const alerts = (x: X) => x.posts.filter((p) => p[0] === 'general')
  const audits = (x: X, f: (e: string, fields?: Record<string, string>) => boolean) =>
    x.audit.filter(([e, fields]) => f(e, fields))
  const stuck = async (o: Parameters<typeof setup>[0] = {}) => {
    const x = setup({ threads: NAMED, updates: { defaultThread: 'general' }, ...o })
    await live(x)
    refuse(x, 'row_under_box')
    wake(x)
    return x
  }

  it('goes once per run to the default thread, never the stuck one, however many ticks follow', async () => {
    const x = await stuck()
    await ticks(x, 50)
    await ticks(x, 70)
    expect(alerts(x).map((p) => p[1])).toEqual([lines.deafAlert('Trip', 'trip', 0)])
    expect(said(x)).toEqual([DEAF_LINE]) // the stuck thread got its one quiet line, and no alert
    expect(audits(x, (e, f) => e === 'deaf_thread' && f?.step === 'alert')).toHaveLength(1)
    expect(audits(x, (e, f) => e === 'deaf_alert' && f?.outcome === 'sent' && f.to === 'general')).toHaveLength(1)
  })

  it('a clear failure is tried again after the retry interval, at most 3 posts in all, with one gave_up', async () => {
    const x = await stuck({ postOutcome: () => 'failed' })
    const failed = () => audits(x, (e, f) => e === 'deaf_alert' && f?.outcome === 'failed').length
    for (let i = 0; i < 120 && failed() === 0; i++) await x.tick() // to the first failure, whenever Needs you came
    expect(failed()).toBe(1)
    await x.tick(59) // the Mac's deafAlertRetry is 60 s
    expect(failed()).toBe(1) // not before the Mac's deafAlertRetry (60 s), whatever notice_retry_s says
    await x.tick(1)
    expect(failed()).toBe(2)
    await x.tick(DEAF_ALERT_RETRY_S)
    expect(failed()).toBe(3)
    await x.tick(DEAF_ALERT_RETRY_S)
    await x.tick(DEAF_ALERT_RETRY_S)
    expect(failed()).toBe(3)
    expect(audits(x, (e, f) => e === 'deaf_alert' && f?.step === 'gave_up')).toHaveLength(1)
  })

  it('a new run, after the first one ended, alerts again', async () => {
    const x = await stuck()
    await ticks(x, 50)
    heal(x)
    await ticks(x, 4)
    expect(alerts(x)).toHaveLength(1)
    refuse(x, 'row_under_box')
    writeWake(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: ['m_01HZZZZZZZZZZZZZZZZZZZZZZY'],
      at: new Date(x.wall()).toISOString(),
      reason: 'message',
      action: 'pointer',
    })
    await ticks(x, 60)
    expect(alerts(x)).toHaveLength(2)
  })

  it('config.json that cannot be read: the alert still goes, to the inbox', async () => {
    const x = await stuck({ updates: { defaultThread: null } })
    await ticks(x, 50)
    expect(x.posts.filter((p) => p[0] === NOTICE_FALLBACK_THREAD).map((p) => p[1])).toEqual([
      lines.deafAlert('Trip', 'trip', 0),
    ])
    expect(audits(x, (e, f) => e === 'deaf_alert' && f?.to === NOTICE_FALLBACK_THREAD)).toHaveLength(1)
  })

  it('a run that gave up after 3 failures leaves the next run its own 3 tries', async () => {
    let outcome: 'failed' | 'sent' = 'failed'
    const x = await stuck({ postOutcome: () => outcome })
    await ticks(x, 50)
    for (let i = 0; i < 3; i++) await x.tick(DEAF_ALERT_RETRY_S)
    expect(audits(x, (e, f) => e === 'deaf_alert' && f?.step === 'gave_up')).toHaveLength(1)
    heal(x)
    await ticks(x, 15)
    outcome = 'sent'
    refuse(x, 'row_under_box')
    writeWake(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: ['m_01HZZZZZZZZZZZZZZZZZZZZZZX'],
      at: new Date(x.wall()).toISOString(),
      reason: 'message',
      action: 'pointer',
    })
    await ticks(x, 60)
    expect(audits(x, (e, f) => e === 'deaf_alert' && f?.outcome === 'sent')).toHaveLength(1)
  })

  it('says how long in the Mac’s words: under a minute, 1 minute, 7 minutes', () => {
    const head = 'Needs you: Talos has not been able to send anything to the "Trip" thread for '
    const tail =
      ', because its screen shows something Talos does not recognise. Restarting that thread usually fixes this and keeps the conversation. Restart is in that thread\'s settings, under "Its own agent". Until it clears, scheduled runs go to Main and your messages to that thread are offered to Main from a card.'
    expect(lines.deafAlert('Trip', 'trip', 45)).toBe(`${head}under a minute${tail}`)
    expect(lines.deafAlert('Trip', 'trip', 60)).toBe(`${head}1 minute${tail}`)
    expect(lines.deafAlert('Trip', 'trip', 119)).toBe(`${head}1 minute${tail}`)
    expect(lines.deafAlert('Trip', 'trip', 7 * 60 + 20)).toBe(`${head}7 minutes${tail}`)
  })
})

describe('each skip guard of the look, alone (deaf-notices.ts look)', () => {
  /** A run in progress (a few refused ticks), no pointer owed any more, typing healthy: only the pane and the flags matter now. */
  const armed = async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    refuse(x, 'row_under_box')
    wake(x)
    await ticks(x, 5)
    await x.tick(CLAIM_DEADLINE_MS / 1000 + 5)
    heal(x)
    const w = x.m.workers.get('trip') as WorkerRuntime
    return { x, w }
  }
  const DEAF_ROWS = '⏺ Buy $50 of credits' // a row under the box Talos does not know
  /** How many seconds of deaf time one more second adds, with the worker and its pane set up as `set` says (the look is taken twice, a second apart). */
  const added = async (
    { x, w }: Awaited<ReturnType<typeof armed>>,
    set: () => void,
    typing: () => Promise<boolean> = async () => false,
  ) => {
    set()
    const run = w.notes.deaf
    const deaf = engineOf(x.lifecycle).notices.deaf
    await deaf.tick(w, typing)
    const before = run.observed
    x.clock.jump(1000)
    await deaf.tick(w, typing)
    return run.observed - before
  }

  it('control: a deaf pane, nothing else, adds deaf time', async () => {
    const a = await armed()
    expect(await added(a, () => (a.x.host().status = DEAF_ROWS))).toBe(1)
  })
  it('a dialog on the rows (before its flag is set) adds nothing', async () => {
    const a = await armed()
    expect(a.w.notes.needsYou).toBeNull()
    expect(await added(a, () => (a.x.host().screen = BASH))).toBe(0)
  })
  it('a dialog or prompt flag with plain rows adds nothing', async () => {
    const a = await armed()
    expect(
      await added(a, () => {
        a.x.host().status = DEAF_ROWS
        a.w.notes.needsYou = 'trust this folder'
      }),
    ).toBe(0)
  })
  it('a prompt the prompt watch holds, with plain rows, adds nothing', async () => {
    const a = await armed()
    expect(
      await added(a, () => {
        a.x.host().status = DEAF_ROWS
        a.w.notes.promptWatch.current = { title: 'a prompt', signature: 's', hash: 'h' } as never
      }),
    ).toBe(0)
  })
  it('the scrolled-back hold adds nothing', async () => {
    const a = await armed()
    expect(
      await added(a, () => {
        a.x.host().status = DEAF_ROWS
        a.w.heldFor = 'copy_mode'
      }),
    ).toBe(0)
  })
  it('a busy turn with no input box adds nothing; the same pane, not busy, does', async () => {
    const a = await armed()
    const rows = () => (a.x.host().screen = ['some output', 'and more output'])
    expect(await added(a, rows)).toBe(1)
    expect(
      await added(a, () => {
        rows()
        a.w.entry = { ...a.w.entry, state: 'busy' }
      }),
    ).toBe(0)
  })
  it('the owner typing adds nothing', async () => {
    const a = await armed()
    expect(
      await added(
        a,
        () => (a.x.host().status = DEAF_ROWS),
        async () => true,
      ),
    ).toBe(0)
  })
})
