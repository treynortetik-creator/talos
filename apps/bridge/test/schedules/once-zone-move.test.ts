// The Mac lands in another zone. The agent is told the owner's time (`local_time`) in the zone of Settings; the scheduler reads a
// one-time job in the Mac's zone. A job proposed for "in one hour" must run in one hour, or be refused with a way to put it right.
// The move is simulated with the `TZ` that Chronos runs with; a real Mac changes /etc/localtime.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { eventually } from '../helpers.ts'
import { ChronosBox, draft, REPO, SCHED_START_MS, type SchedHarness, startSched, TZ } from './harness.ts'

setDefaultTimeout(t(60_000))
const LIMIT = SCHED_START_MS + t(60_000)
const NOW = '2026-10-05T18:00:00Z' // 14:00 in New York, 08:00 in Honolulu, 20:00 in Berlin
let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

/** Starts on the Chronos the app ships (apps/chronos), not the older vendored copy the harness uses by default. */
async function start(settingsZone: string, now = NOW, jobs: Array<ReturnType<typeof draft>> = []) {
  const box = new ChronosBox(now, TZ, join(REPO, 'apps', 'chronos'))
  box.configure({ sessionRunner: 'talos', approvalRequired: true })
  for (const j of jobs) box.create(j)
  h = await startSched({ now, box, config: ((c: object) => ({ ...c, timezone: settingsZone })) as never })
}
/** What macOS does when the Mac lands: every later Chronos process reads the new zone. */
function moveTo(zone: string) {
  const s = readFileSync(h.box.bin, 'utf8')
  const next = s.replace("TZ='America/New_York'", `TZ='${zone}'`)
  expect(next).not.toBe(s)
  writeFileSync(h.box.bin, next, { mode: 0o755 })
}
async function propose(args: Record<string, unknown>) {
  const r = await h.bridge.callTool('schedule_propose', {
    op: 'create',
    thread_id: 'general',
    reason: 'Asked',
    name: 'Call the hotel',
    prompt: 'Remind the owner to call the hotel.\n',
    ...args,
  })
  return { refused: Boolean(r.isError), text: r.content[0]?.text ?? '' }
}
const once = (at: string) => propose({ when: { type: 'once', at } })

/** The agent's own arithmetic: `local_time` and an hour. Told that the time needs an offset, it adds the one of `local_time`. */
async function inOneHour() {
  await h.app.sendMessage('general', 'Remind me in one hour to call the hotel')
  await eventually(() => expect(h.notes.some((n) => n.meta.local_time)).toBe(true))
  const local = h.notes.find((n) => n.meta.local_time)?.meta.local_time as string
  const at = new Date(Date.parse(`${local.slice(0, 16)}Z`) + 3600_000).toISOString().slice(0, 16)
  const first = await once(at)
  if (!first.refused) return { first, last: first }
  return { first, last: await once(`${at}${local.slice(19)}`) }
}
type SchedCard = { id: string; payload_hash: string; payload: { preview: { next_runs: string[] } } }
async function cardOf() {
  const f = await h.app.expectFrame('card.create', (c) => c.card.kind === 'schedule', { direction: 'in' })
  return f.card as unknown as SchedCard
}
const cardsSent = () => h.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === 'card.create')
async function approve(card: SchedCard) {
  const stepup_token = h.relay.mintStepup(`card:${card.id}`)
  await h.app.resolveCard(card as never, 'primary', card.payload_hash, { stepup_token })
  return h.app.expectFrame('card.update', (c) => c.card_id === card.id && ['done', 'failed'].includes(c.state), {
    direction: 'in',
  })
}
const minutesOff = (card: SchedCard) =>
  Math.round((Date.parse(card.payload.preview.next_runs[0] as string) - h.clock.now()) / 60_000)

describe('"in one hour" after the Mac changed zone', () => {
  test.each([
    ['no move', 'America/New_York', false],
    ['flown west', 'Pacific/Honolulu', true],
    ['flown east', 'Europe/Berlin', true],
  ])(
    'Settings says New York, %s: the card is for one hour from now (%s)',
    async (_name, zone, asksForOffset) => {
      await start('America/New_York')
      if (zone !== TZ) moveTo(zone)
      const { first, last } = await inOneHour()
      expect(first.refused).toBe(asksForOffset)
      if (asksForOffset) {
        expect(first.text).toContain('America/New_York (now 2026-10-05T14:00-04:00)')
        expect(first.text).toContain(zone === 'Europe/Berlin' ? '2026-10-05T20:00+02:00' : '2026-10-05T08:00-10:00')
        expect(first.text).toContain('Nothing was proposed.')
      }
      expect(last.refused, last.text).toBe(false)
      expect(last.text).toContain(`the scheduler's zone is ${zone}, where it is now`)
      const card = await cardOf()
      expect(card.payload.preview.next_runs).toHaveLength(1)
      expect(Math.abs(minutesOff(card) - 60)).toBeLessThanOrEqual(1)
      expect(cardsSent()).toHaveLength(1)
    },
    LIMIT,
  )

  test(
    'Settings says Honolulu, the Mac is in New York: the approved reminder runs in an hour, not at once',
    async () => {
      await start('Pacific/Honolulu')
      await inOneHour()
      const done = await approve(await cardOf())
      expect(done.state).toBe('done')
      await h.advance(3 * 60_000)
      expect(h.notesOf('schedule_run')).toEqual([])
      await h.advance(59 * 60_000)
      await eventually(() => expect(h.notesOf('schedule_run')).toHaveLength(1))
    },
    LIMIT,
  )

  test(
    'the Mac moves while the card waits: approving it saves nothing and says why',
    async () => {
      await start('America/New_York')
      expect((await once('2026-10-05T15:00')).refused).toBe(false)
      const card = await cardOf()
      moveTo('Europe/Berlin')
      const done = await approve(card)
      expect(done.state).toBe('failed')
      expect(done.result?.text).toContain('time zone changed from America/New_York to Europe/Berlin')
      expect(h.box.cli(['list']).out).not.toContain('call-the-hotel')
    },
    LIMIT,
  )
})

describe('the time of a one-time job', () => {
  test(
    'in the past: refused, with the time it is now, and no card',
    async () => {
      await start('America/New_York')
      for (const at of ['2026-10-05T13:00', '2026-10-05T17:00Z', '2026-10-05T14:00']) {
        const r = await once(at)
        expect(r.refused, at).toBe(true)
        expect(r.text).toContain('has already passed. It is now 2026-10-05T14:00-04:00')
      }
      expect(cardsSent()).toEqual([])
    },
    LIMIT,
  )

  test(
    'not a real time, or one the scheduler cannot hold (the second 01:30 of a fall-back night): refused',
    async () => {
      await start('America/New_York')
      expect((await once('2026-02-31T09:00Z')).text).toContain('not a real time')
      expect((await once('tomorrow')).refused).toBe(true)
      const second = await once('2026-11-01T01:30-05:00')
      expect(second.refused).toBe(true)
      expect(second.text).toContain('Give 2026-11-01T02:00-05:00 or later')
      expect(cardsSent()).toEqual([])
      expect((await once('2026-11-01T01:30-04:00')).refused).toBe(false) // the first one it can hold
      expect((await cardOf()).payload.preview.next_runs).toEqual(['2026-11-01T01:30:00-04:00'])
    },
    LIMIT,
  )

  test(
    'moving a job takes an offset too; turning a finished one-time job back on needs a new time',
    async () => {
      const past = draft({ id: 'old', name: 'Old', enabled: false, when: { type: 'once', at: '2026-10-05T13:00' } })
      await start('America/New_York', NOW, [past])
      const change = { op: 'update', id: 'old', name: undefined, prompt: undefined, enabled: true }
      const bare = await propose(change)
      expect(bare.refused).toBe(true)
      expect(bare.text).toContain('has already passed')
      expect(cardsSent()).toEqual([])
      const moved = await propose({ ...change, when: { type: 'once', at: '2026-10-05T19:00Z' } })
      expect(moved.refused, moved.text).toBe(false)
      expect((await cardOf()).payload.preview.next_runs).toEqual(['2026-10-05T15:00:00-04:00'])
    },
    LIMIT,
  )

  test(
    'a repeating job is taken as it was, and the answer names the zone its times are in',
    async () => {
      await start('America/New_York')
      moveTo('Europe/Berlin')
      const r = await propose({ when: { type: 'daily', time: '07:30' } })
      expect(r.refused, r.text).toBe(false)
      expect(r.text).toContain("the scheduler's zone is Europe/Berlin, where it is now 2026-10-05T20:00+02:00")
      expect((await cardOf()).payload.preview.next_runs[0]).toBe('2026-10-06T07:30:00+02:00')
    },
    LIMIT,
  )
})

const resultOf = (f: Awaited<ReturnType<typeof approve>>) => ({ state: f.state, text: f.result?.text ?? '' })
const HOUR = 3600_000
const jobIds = () => h.box.api<{ schedules: Array<{ id: string }> }>(['snapshot']).schedules.map((s) => s.id)

describe('a refused time without an offset is given back on both clocks, each with the offset of that date', () => {
  test(
    'both ways across a clock change; each reading, sent back as given, is the moment it says',
    async () => {
      await start('America/New_York')
      moveTo('Europe/Berlin')
      const dec = await once('2026-12-24T09:00')
      expect(dec.refused).toBe(true)
      expect(dec.text).toContain('2026-12-24T09:00-05:00') // New York in December, not October's -04:00
      expect(dec.text).toContain('2026-12-24T09:00+01:00') // Berlin in December, not October's +02:00
      expect(dec.text).not.toContain('T09:00-04:00')
      // the week when Berlin has changed its clocks and New York has not
      const oct = await once('2026-10-28T09:00')
      expect(oct.text).toContain('2026-10-28T09:00-04:00')
      expect(oct.text).toContain('2026-10-28T09:00+01:00')
      // the hour New York has twice: both passes
      const twice = await once('2026-11-01T01:30')
      expect(twice.text).toContain('2026-11-01T01:30-04:00 or 2026-11-01T01:30-05:00')
      // an hour New York skips
      const skipped = await once('2027-03-14T02:30')
      expect(skipped.text).toContain('a time that does not happen (the clocks skip it)')
      expect(skipped.text).toContain('2027-03-14T02:30+01:00')
      const skippedThere = await once('2027-03-28T02:30') // Berlin skips it, New York does not
      expect(skippedThere.text).toContain('2027-03-28T02:30-04:00')
      // 15:00 is ahead in New York and gone in Berlin
      const half = await once('2026-10-05T15:00')
      expect(half.text).toContain('2026-10-05T15:00-04:00. On')
      expect(half.text).toContain('2026-10-05T15:00+02:00 (already passed)')
      expect(cardsSent()).toEqual([])

      expect((await once('2026-12-24T09:00-05:00')).text).toContain('It runs once, at 2026-12-24T15:00+01:00')
      expect((await cardOf()).payload.preview.next_runs).toEqual(['2026-12-24T15:00:00+01:00'])
    },
    LIMIT,
  )
})

describe('a card approved after the time of its one-time job', () => {
  test.each([
    ['5 hours', 5, undefined],
    ['exactly the default window of 3 hours after its time', 4, undefined],
    ['past a short window', 1.5, 20],
  ])(
    '%s later, past its catch-up window: nothing is saved, and it says why',
    async (_name, hours, catchup) => {
      await start('America/New_York')
      const r = await propose({
        when: { type: 'once', at: '2026-10-05T15:00' },
        ...(catchup ? { catchup_min: catchup } : {}),
      })
      expect(r.refused, r.text).toBe(false)
      const card = await cardOf()
      await h.advance(hours * HOUR)
      const { state, text } = resultOf(await approve(card))
      expect(state).toBe('failed')
      expect(text).toContain('has passed, so it would never run. Nothing was saved.')
      expect(jobIds()).toEqual([])
    },
    LIMIT,
  )

  test(
    'inside its catch-up window: it is saved, says it runs now, and runs once',
    async () => {
      await start('America/New_York')
      await once('2026-10-05T15:00')
      const card = await cardOf()
      await h.advance(2 * HOUR)
      const { state, text } = resultOf(await approve(card))
      expect(state).toBe('done')
      expect(text).toBe('Saved. Its time, Mon 3:00 PM, has passed, so it runs now.')
      await h.advance(60_000)
      await eventually(() => expect(h.notesOf('schedule_run')).toHaveLength(1))
    },
    LIMIT,
  )

  test(
    'inside the window with everything paused: it does not claim to run now',
    async () => {
      await start('America/New_York')
      await once('2026-10-05T15:00')
      const card = await cardOf()
      const f = await h.app.controlSchedule('pause_all', null)
      await h.app.expectFrame('ack', (a) => a.ref === f.id, { direction: 'in' })
      await h.advance(2 * HOUR)
      expect(resultOf(await approve(card)).text).toBe(
        'Saved. Its time, Mon 3:00 PM, has passed and it is paused: it runs only if you resume it before Mon 6:00 PM.',
      )
    },
    LIMIT,
  )

  test(
    'a new time for a job, or turning it on, is held to the same rule; a job that stays off is not',
    async () => {
      const off = (id: string) =>
        draft({ id, name: id, enabled: false, when: { type: 'once', at: '2026-10-05T15:00' }, catchup_min: 30 })
      await start('America/New_York', NOW, [off('moved'), off('turned-on'), off('stays-off')])
      const upd = { op: 'update', name: undefined, prompt: undefined }
      const at = { type: 'once', at: '2026-10-05T15:30' }
      const cards: SchedCard[] = []
      for (const args of [
        { ...upd, id: 'moved', enabled: true, when: at },
        { ...upd, id: 'turned-on', enabled: true },
        { ...upd, id: 'stays-off', when: at },
      ]) {
        const r = await propose(args)
        expect(r.refused, r.text).toBe(false)
        expect(r.text.includes('The job is off')).toBe(args.id === 'stays-off')
        expect(r.text.includes('It runs once')).toBe(args.id === 'moved')
        const sent = cardsSent().at(-1)?.raw as unknown as { card: SchedCard }
        cards.push(sent.card)
      }
      expect(new Set(cards.map((c) => c.id)).size).toBe(3)
      await h.advance(3 * HOUR)
      const [moved, on, stays] = cards as [SchedCard, SchedCard, SchedCard]
      expect(resultOf(await approve(moved)).state).toBe('failed')
      expect(resultOf(await approve(on)).state).toBe('failed')
      expect(resultOf(await approve(stays))).toEqual({ state: 'done', text: 'Saved.' }) // no "Next run": it is off
      const rows = h.box.api<{ schedules: Array<{ id: string; enabled: boolean }> }>(['snapshot']).schedules
      expect(rows.map((s) => s.enabled)).toEqual([false, false, false])
    },
    LIMIT,
  )

  test(
    "the owner's own form: a time too far gone to run is not saved either",
    async () => {
      await start('America/New_York')
      const save = (id: string, at: string) =>
        h.app.sendSchedule('schedule.patch', {
          change: { op: 'create', draft: { ...draft({ id, when: { type: 'once', at } }), thread_id: null } },
          thread_id: 'general',
          form_save: true,
        })
      const late = await save('too-late', '2026-10-05T09:00')
      const err = await h.app.expectFrame('error', (e) => e.ref === late.id, { direction: 'in' })
      expect(err.message).toContain('it would never run. Nothing was saved.')
      const good = await save('just-gone', '2026-10-05T13:00')
      expect((await h.app.expectFrame('ack', (a) => a.ref === good.id, { direction: 'in' })).applied).toBe(true)
      expect(jobIds()).toEqual(['just-gone'])
    },
    LIMIT,
  )
})

describe('a change the scheduler would take and never run at the promised moment', () => {
  test(
    'turning a waiting job on is refused when the Mac has moved since the card was drawn',
    async () => {
      const off = draft({ id: 'old', name: 'Old', enabled: false, when: { type: 'once', at: '2026-10-06T09:00' } })
      await start('America/New_York', NOW, [off])
      const r = await propose({ op: 'update', id: 'old', name: undefined, prompt: undefined, enabled: true })
      expect(r.refused, r.text).toBe(false)
      const card = await cardOf()
      moveTo('Europe/Berlin')
      const { state, text } = resultOf(await approve(card))
      expect(state).toBe('failed')
      expect(text).toContain('time zone changed from America/New_York to Europe/Berlin')
    },
    LIMIT,
  )

  test(
    'a job already done for that date cannot be set again for later the same day: refused, a new job is taken',
    async () => {
      const done = draft({ id: 'old', name: 'Old', enabled: false, when: { type: 'once', at: '2026-10-05T13:00' } })
      await start('America/New_York', NOW, [done])
      writeFileSync(join(h.box.stateDir(), 'ran-old-2026-10-05'), '')
      const upd = { op: 'update', id: 'old', name: undefined, prompt: undefined, enabled: true }
      const again = await propose({ ...upd, when: { type: 'once', at: '2026-10-05T17:00' } })
      expect(again.refused).toBe(true)
      expect(again.text).toContain('already done for that date. Nothing was proposed. Create a new job')
      expect(cardsSent()).toEqual([])
      expect((await propose({ ...upd, when: { type: 'once', at: '2026-10-06T17:00' } })).refused).toBe(false)
      expect((await once('2026-10-05T17:00')).refused).toBe(false)
    },
    LIMIT,
  )
})
