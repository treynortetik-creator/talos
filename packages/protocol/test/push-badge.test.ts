import { describe, expect, it } from 'vitest'
import { badgeCount, bindingFrom, Card, payloadHash, WorkersStatus } from '../src/index.ts'

const card = Card.parse({
  id: 'c_01JBF3V7Q8K2M4N6P8R0S2T401',
  thread_id: 'general',
  kind: 'generic',
  title: 'T',
  destination: [],
  body_format: 'plain',
  primary_label: 'Yes',
  kill_label: 'No',
  risk: 'low',
  origin: 'chat',
  allow_edit: false,
  allow_revise: false,
  expires_at: '2026-10-28T18:00:00.000Z',
  fields: [],
  attachments: [],
  payload: {},
  payload_hash: `sha256:${'0'.repeat(64)}`,
  state: 'pending',
  created_at: '2026-10-28T15:00:00.000Z',
})
const signed = { ...card, payload_hash: payloadHash(bindingFrom(card)) }
const now = Date.parse('2026-10-28T16:00:00.000Z')

describe('badgeCount leaves out an altered card', () => {
  it('counts a card that matches its hash, not one that was changed', () => {
    expect(badgeCount({ cards: [signed], unread: {}, threads: [] }, now)).toBe(1)
    expect(
      badgeCount({ cards: [{ ...signed, title: 'Something else' } as typeof signed], unread: {}, threads: [] }, now),
    ).toBe(0)
  })
})

describe('badgeCount and threads that wait on the owner with no card', () => {
  const SINCE = '2026-10-28T15:30:00.000Z'
  const threads = [
    { id: 'general' },
    { id: 'trip' },
    { id: 'off', notify: 'off' },
    { id: 'old', archived: true },
    { id: 'inbox', kind: 'system' },
  ]
  const workers = (ids: string[], supervisor_online = true) =>
    WorkersStatus.parse({
      supported: true,
      supervisor_online,
      threads: ids.map((thread_id) => ({ thread_id, state: 'live', needs_you: { kind: 'sign in', since: SINCE } })),
      governor: { state: 'ok' },
      at: SINCE,
    })
  const count = (o: Partial<Parameters<typeof badgeCount>[0]>) =>
    badgeCount({ cards: [], unread: {}, threads, mac_online: true, ...o }, now)
  const marked = (id: string) => ({ [id]: { state: 'needs_you' as const } })

  it.each([
    ['a session wait', { workers: workers(['trip']) }, 1],
    ['a needs_you mark', { statuses: marked('trip') }, 1],
    ['both in one thread', { workers: workers(['trip']), statuses: marked('trip') }, 1],
    ['two threads', { workers: workers(['trip', 'general']) }, 2],
    ['a working thread', { statuses: { trip: { state: 'working' as const } } }, 0],
    ['alerts off: a wait counts as a card does', { workers: workers(['off']) }, 1],
    ['archived', { workers: workers(['old']), statuses: marked('old') }, 0],
    ['system', { workers: workers(['inbox']), statuses: marked('inbox') }, 0],
    ['a thread that is gone', { workers: workers(['deleted']), statuses: marked('deleted') }, 0],
    ['a supervisor not reporting', { workers: workers(['trip'], false) }, 0],
    ['the Mac away: the last picture is not a live wait', { workers: workers(['trip']), mac_online: false }, 0],
    ['the Mac away: the mark stays, as on Home', { statuses: marked('trip'), mac_online: false }, 1],
  ])('%s', (_n, o, want) => {
    expect(count(o)).toBe(want)
  })

  it('a waiting thread is one thing to do, however many unread replies it has; other threads keep theirs', () => {
    expect(count({ workers: workers(['trip']), unread: { trip: 3 } })).toBe(1)
    expect(count({ workers: workers(['trip']), unread: { trip: 3, general: 2 } })).toBe(3)
  })

  it('never on top of a card in the same thread, a card that was altered included; an expired card covers nothing', () => {
    const wait = { workers: workers(['general']) }
    expect(count({ ...wait, cards: [signed] })).toBe(1)
    expect(count({ ...wait, cards: [signed], unread: { general: 2 } })).toBe(3) // as before: the card and the unread
    expect(count({ ...wait, cards: [{ ...signed, title: 'Something else' } as typeof signed] })).toBe(0) // under "Can't verify"
    expect(count({ ...wait, cards: [{ ...signed, expires_at: '2026-10-28T15:59:00.000Z' } as typeof signed] })).toBe(1)
    expect(count({ workers: workers(['trip']), cards: [signed] })).toBe(2) // another thread's card
  })

  describe("Main's own wait (#2165), counted once on the thread Main answers in, as Home shows it", () => {
    const mainWorkers = (kind = 'sign in', supervisor_online = true) =>
      WorkersStatus.parse({
        supported: true,
        supervisor_online,
        threads: [],
        main_needs_you: { kind, since: SINCE },
        governor: { state: 'ok' },
        at: SINCE,
      })
    const main = (o: Partial<Parameters<typeof badgeCount>[0]> = {}) =>
      count({ workers: mainWorkers(), default_thread: 'general', ...o })
    const dialog = (dialog_kind: string, thread_id = 'general') =>
      ({
        state: 'pending',
        kind: 'dialog',
        thread_id,
        expires_at: '2026-10-28T17:00:00.000Z',
        payload: { dialog_kind },
      }) as never

    it('counts nothing while the Mac is away, the supervisor is silent, or there is no such thread', () => {
      expect(main({ mac_online: false })).toBe(0)
      expect(count({ workers: mainWorkers('sign in', false), default_thread: 'general' })).toBe(0)
      expect(main({ default_thread: 'deleted' })).toBe(0)
    })
    it('an altered card for that same prompt hides nothing: Main waits, as Home shows it, and the card is not counted', () => {
      const altered = { ...signed, kind: 'dialog', payload: { dialog_kind: 'login' } } as never // its hash is the generic card's
      expect(main({ cards: [altered] })).toBe(1)
      expect(main({ cards: [altered], unread: { general: 4 } })).toBe(1)
    })
    it('a card for that same prompt counts it, so Main does not count again; any other card does not hide it', () => {
      expect(main({ cards: [dialog('login')] })).toBe(1)
      expect(main({ cards: [dialog('trust')] })).toBe(2)
      expect(main({ cards: [dialog('login', 'trip')] })).toBe(2) // another thread's card for it is no sign-in link card
    })
  })
})
