// The clean-up keeps an item nobody has opened 30 days and a handled one BUFFER_DAYS, and leaves a snoozed item alone.
import { afterEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { framesOf, type Loose, type Setup, setup } from './harness.ts'

afterEach(() => resetAuthImplementation())
const H = 3600_000
const DAY = 24 * H
const FRAME = { v: 1, type: 'inbox.update', id: '01JBF3WA0H1J2K3M4N5P6Q7R8S', ts: '2026-10-28T15:00:00.000Z' }

async function one(opts: Parameters<typeof setup>[0] = {}) {
  const s = setup(opts)
  const c = await s.create('generic')
  const ts = new Date(s.f.clock.now()).toISOString()
  await s.send('generic', c.id, c.secret, { title: 'Sign the lease', priority: 'high', ts }, { id: 'i1' })
  await s.drain()
  const id = (await list(s))[0]?.id as string
  expect(id).toBeTruthy()
  return { s, id }
}
const list = async (s: Setup, state = '') =>
  ((await (await s.api('GET', `/api/inbox?tab=priority${state}`)).json()) as { items: Loose[] }).items
const states = async (s: Setup) => (await list(s)).map((i) => [i.id, i.state])
const update = (s: Setup, id: string, over: Loose) => s.f.bus.injectAppFrame({ ...FRAME, event_id: id, ...over })
const snooze = (s: Setup, id: string, ms: number) =>
  update(s, id, { state: 'snoozed', snooze_until: new Date(s.f.clock.now() + ms).toISOString() })
async function pass(s: Setup, ms: number, step = H) {
  for (let left = ms; left > 0; left -= step) {
    s.f.clock.advance(Math.min(step, left))
    await s.tick()
  }
}

describe('a snoozed inbox item and the 7-day clean-up', () => {
  it.each([
    ['day 3 (control)', 3 * DAY],
    ['day 7', 6 * DAY + 20 * H],
  ])('an item snoozed overnight on %s comes back', async (_n, age) => {
    const { s, id } = await one()
    await pass(s, age, DAY)
    await snooze(s, id, 10 * H)
    await pass(s, 11 * H)
    expect(await states(s)).toEqual([[id, 'new']])
    expect(framesOf(s.f.bus.toAppsLog, 'inbox.update').map((f) => f.state)).toEqual(['snoozed', 'new'])
  })

  it('a woken item stays its 30 days from the wake-up, and then goes', async () => {
    const { s, id } = await one()
    await pass(s, 6 * DAY + 20 * H, DAY)
    await snooze(s, id, 10 * H)
    await pass(s, 10 * H + 30 * DAY, 10 * H)
    expect(await states(s)).toEqual([[id, 'new']])
    await pass(s, H)
    expect(await states(s)).toEqual([])
    expect(s.count('hooks_events')).toBe(0)
  })

  it.each(['new', 'read', 'done'])(
    'an old snoozed item the owner moves to %s is not deleted at once',
    async (state) => {
      const { s, id } = await one()
      await pass(s, 6 * DAY + 20 * H, DAY)
      await snooze(s, id, 2 * DAY)
      await pass(s, DAY)
      await update(s, id, { state })
      await pass(s, (state === 'new' ? 29 : 6) * DAY, DAY)
      expect((await list(s, state === 'done' ? '&state=done' : '')).map((i) => [i.id, i.state])).toEqual([[id, state]])
      await pass(s, DAY + H)
      expect(s.count('hooks_events')).toBe(0)
    },
  )

  it('an item nobody opened is kept past 7 days and marked before it goes; opening it keeps it 7 more (#2400)', async () => {
    const { s, id } = await one()
    await pass(s, 29 * DAY, DAY)
    expect((await list(s))[0]).toMatchObject({ id, state: 'new', expires_soon: true })
    await update(s, id, { state: 'read' })
    await pass(s, 6 * DAY, DAY)
    expect(await states(s)).toEqual([[id, 'read']])
  })

  it('a wake-up the apps could not be told about is kept and tried again', async () => {
    const { s, id } = await one()
    await pass(s, 6 * DAY + 20 * H, DAY)
    await snooze(s, id, 10 * H)
    const toApps = s.f.bus.toApps
    s.f.bus.toApps = async () => {
      throw new Error('disk full')
    }
    s.f.clock.advance(11 * H)
    await expect(s.tick()).rejects.toThrow('disk full')
    s.f.bus.toApps = toApps
    await s.tick()
    expect(await states(s)).toEqual([[id, 'new']])
  })
})

it('an old item that came due while the relay was off comes back, and is not deleted on the same tick', async () => {
  const { s, id } = await one()
  await snooze(s, id, 10 * DAY)
  s.f.clock.set(s.f.clock.now() + 30 * DAY) // no ticks in between
  await s.tick()
  await s.tick()
  expect(await states(s)).toEqual([[id, 'new']])
})

it('a snooze never keeps a work item the Mac has not taken past its week', async () => {
  const { s, id } = await one()
  s.f.db.prepare('update hooks_events set passthrough = 1, delivered_at = null where event_id = ?').run(id)
  await snooze(s, id, 20 * DAY)
  await pass(s, 7 * DAY, DAY)
  expect(s.count('hooks_events')).toBe(0)
})
