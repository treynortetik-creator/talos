// The Mac lands in another zone. The agent is told the owner's time (`local_time`) in the zone of Settings; the scheduler reads a
// one-time job in the Mac's zone. A job proposed for "in one hour" must run in one hour, or be refused with a way to put it right.
// The move is simulated with the `TZ` that Chronos runs with; a real Mac changes /etc/localtime.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { eventually } from '../helpers.ts'
import { ChronosBox, type draft, REPO, SCHED_START_MS, type SchedHarness, startSched, TZ } from './harness.ts'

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

const resultOf = (f: Awaited<ReturnType<typeof approve>>) => ({ state: f.state, text: f.result?.text ?? '' })
const HOUR = 3600_000
const jobIds = () => h.box.api<{ schedules: Array<{ id: string }> }>(['snapshot']).schedules.map((s) => s.id)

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
})
