// gate-reads: packages/protocol/fixtures/frames/*
// What a push says and counts, and when it is held.

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  asReplyOutcome,
  badgeCount,
  bindingFrom,
  buildApnsBody,
  buildPushPayload,
  Card,
  cardExpiryMs,
  isQuiet,
  linkWords,
  localMinutes,
  markdownToPlain,
  nextQuietEnd,
  outcomeBody,
  type PushConfig,
  type PushIntent,
  PushPayload,
  payloadHash,
  REPLY_OUTCOMES,
  ReplyFrame,
  redact,
  WorkersStatus,
  withoutKeys,
  withPushWords,
} from '../src/index.ts'

describe('push', () => {
  const config: PushConfig = {
    agent: { name: 'Talos' },
    notifications: { show_thread_names: 'fixed_only' },
    threads: [
      { id: 'general', name: 'General', kind: 'fixed' },
      { id: 'inbox', name: 'Inbox', kind: 'system' },
      { id: 'secret_plan', name: 'Q3 layoffs plan', kind: 'agent' },
    ],
  }
  const CARD = 'c_01JBF3V7Q8K2M4N6P8R0S2T4V6'

  describe('buildPushPayload', () => {
    it('hides agent-created thread names under fixed_only, shows them under all, hides everything under none', () => {
      const i: PushIntent = { template: 'reply', thread_id: 'secret_plan' }
      expect(buildPushPayload(i, config).notification.body).toBe('New reply in a thread')
      expect(buildPushPayload(i, { ...config, notifications: { show_thread_names: 'all' } }).notification.body).toBe(
        'New reply in Q3 layoffs plan',
      )
      expect(
        buildPushPayload(
          { template: 'reply', thread_id: 'general' },
          { ...config, notifications: { show_thread_names: 'none' } },
        ).notification.body,
      ).toBe('New reply in a thread')
      expect(buildPushPayload({ template: 'reply', thread_id: 'ghost' }, config).notification.body).toBe(
        'New reply in a thread',
      )
    })

    it('property: random text in message/card/sender fields never appears in the output', () => {
      let seed = 0x9e3779b9
      const rnd = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        return seed / 2 ** 32
      }
      const alphabet =
        'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 <>"\'&;:/\\\u00e9\u4e2d\ud83d\ude00'
      const templates = [
        'reply',
        'needs_you',
        'overnight',
        'session_stopped',
        'device_pinned',
        'bridge_key',
        'storage_full',
      ] as const
      for (let n = 0; n < 500; n++) {
        const text = `zz${Array.from({ length: 12 + Math.floor(rnd() * 40) }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join('')}zz`
        const intent = {
          template: templates[n % templates.length],
          thread_id: n % 2 ? 'general' : undefined,
          // fields a careless caller might try to smuggle in; the type has nowhere for them
          text,
          message_text: text,
          title: text,
          card_title: text,
          sender: text,
          subject: text,
          summary: text,
        } as unknown as PushIntent
        const json = JSON.stringify(buildPushPayload(intent, config))
        expect(json).not.toContain(text)
        expect(json).not.toContain(text.slice(2, 14))
      }
    })
  })

  describe('buildApnsBody (WP-I5)', () => {
    it('property: random text in message/card/sender/subject fields never reaches the APNs body', () => {
      let seed = 0x1234567
      const rnd = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        return seed / 2 ** 32
      }
      const alphabet =
        'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 <>"\'&;:/\\\u00e9\u4e2d\ud83d\ude00'
      const templates = [
        'reply',
        'needs_you',
        'overnight',
        'session_stopped',
        'device_pinned',
        'schedule_failed',
        'mac_back',
      ] as const
      for (let n = 0; n < 500; n++) {
        const text = `zz${Array.from({ length: 12 + Math.floor(rnd() * 40) }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join('')}zz`
        const intent = {
          template: templates[n % templates.length],
          thread_id: n % 2 ? 'general' : undefined,
          card_id: n % 3 ? CARD : undefined,
          text,
          message_text: text,
          title: text,
          card_title: text,
          sender: text,
          subject: text,
        } as unknown as PushIntent
        const json = JSON.stringify(buildApnsBody(buildPushPayload(intent, config)))
        expect(json).not.toContain(text)
        expect(json).not.toContain(text.slice(2, 14))
      }
    })

    it('only a card push with a card id gets the Approve category; everything else is Open', () => {
      const cat = (i: PushIntent) => buildApnsBody(buildPushPayload(i, config)).aps.category
      expect(cat({ template: 'needs_you', card_id: CARD })).toBe('TALOS_CARD')
      expect(cat({ template: 'needs_you', thread_id: 'general' })).toBe('TALOS_OPEN')
      expect(cat({ template: 'reply', thread_id: 'general' })).toBe('TALOS_OPEN')
      expect(cat({ template: 'device_pinned' })).toBe('TALOS_OPEN')
    })
  })
})

describe('push badge', () => {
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

    it('never on top of a card in the same thread, a card that was altered included; an expired card covers nothing', () => {
      const wait = { workers: workers(['general']) }
      expect(count({ ...wait, cards: [signed] })).toBe(1)
      expect(count({ ...wait, cards: [signed], unread: { general: 2 } })).toBe(3) // as before: the card and the unread
      expect(count({ ...wait, cards: [{ ...signed, title: 'Something else' } as typeof signed] })).toBe(0) // under "Can't verify"
      expect(count({ ...wait, cards: [{ ...signed, expires_at: '2026-10-28T15:59:00.000Z' } as typeof signed] })).toBe(
        1,
      )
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
      it('an altered card for that same prompt hides nothing: Main waits, as Home shows it, and the card is not counted', () => {
        const altered = { ...signed, kind: 'dialog', payload: { dialog_kind: 'login' } } as never // its hash is the generic card's
        expect(main({ cards: [altered] })).toBe(1)
        expect(main({ cards: [altered], unread: { general: 4 } })).toBe(1)
      })
    })
  })
})

describe('push outcome', () => {
  // How a turn ended, in a push (owner roadmap #2): the outcome on a reply changes the fixed text's verb ("Done in General") and
  // the start of the sealed body ("Done: {first line}"). No outcome, or one this build does not know: today's words, unchanged.
  const CFG: PushConfig = {
    agent: { name: 'Talos' },
    notifications: { show_thread_names: 'fixed_only' },
    threads: [
      { id: 'general', name: 'General', kind: 'fixed' },
      { id: 'launch_notes', name: 'Launch notes', kind: 'agent' },
    ],
  }
  const FIXTURE = JSON.parse(readFileSync(new URL('../fixtures/frames/reply.outcome.json', import.meta.url), 'utf8'))

  describe('the fixed text of a turn-end reply', () => {
    it('no outcome, or one this build does not know: exactly "New reply in {thread}"', () => {
      expect(buildPushPayload({ template: 'reply', thread_id: 'general' }, CFG).notification.body).toBe(
        'New reply in General',
      )
      expect(
        buildPushPayload({ template: 'reply', thread_id: 'general', outcome: 'later' as never }, CFG).notification.body,
      ).toBe('New reply in General')
      expect(asReplyOutcome('constructor')).toBeUndefined()
      expect(REPLY_OUTCOMES.map(asReplyOutcome)).toEqual([...REPLY_OUTCOMES])
    })
  })

  describe('the sealed body of a turn-end reply', () => {
    it('a key in the first line is redacted, by the shared redactor', () => {
      const body = outcomeBody('done', 'use sk' + '-ant-api03-EXAMPLEEXAMPLE for the run')
      expect(body).not.toContain('EXAMPLEEXAMPLE')
      expect(body).toContain('[redacted]')
      expect(redact('sk' + '-ant-api03-EXAMPLEEXAMPLE')).toBe('[redacted]')
    })
  })

  describe('ReplyFrame.outcome on the wire', () => {
    it('an older relay (the schema without the field) still takes the frame and drops the field', () => {
      const old = ReplyFrame.omit({ outcome: true })
      const r = old.safeParse(FIXTURE)
      expect(r.success).toBe(true)
      expect(r.data).not.toHaveProperty('outcome')
    })
  })
})

describe('push overnight', () => {
  const cfg = (name: string): PushConfig => ({
    agent: { name },
    notifications: { show_thread_names: 'fixed_only' },
    threads: [],
  })

  describe('overnight push', () => {
    it('is a body the Mac app lets through, for one item and for many', () => {
      const swift = readFileSync(
        new URL('../../../apps/desktop/Sources/TalosDesktopCore/NotificationPolicy.swift', import.meta.url),
        'utf8',
      )
      const pattern = swift.match(/#"(\^Overnight: .*?\$)"#/)?.[1]
      expect(pattern).toBeDefined()
      for (const count of [0, 1, 2, 99_999]) {
        const { body } = buildPushPayload({ template: 'overnight', count }, cfg('Talos')).notification
        expect(body).toMatch(new RegExp(pattern as string))
      }
    })
  })
})

describe('push words', () => {
  // Real words for a browser push: the thread name and a one-line preview, inside the limits the service worker's parser has.
  const cfg = {
    agent: { name: 'Talos' },
    notifications: { show_thread_names: 'all' as const },
    threads: [{ id: 'general', name: 'General', kind: 'fixed' as const }],
  }
  const reply = () => buildPushPayload({ template: 'reply', thread_id: 'general', app_badge: 2 }, cfg)

  describe('withPushWords', () => {
    it('shows a Markdown link as its words', () => {
      const p = withPushWords(reply(), { thread: 'General', text: 'Turn it off in [Settings](/settings).' })
      expect(p.notification.body).toBe('Turn it off in Settings.')
      // the order both senders use: a plain reply first loses its addresses, then its marks
      expect(markdownToPlain(linkWords('**Now** in [Settings](/settings)'))).toBe('Now in Settings')
    })

    it('puts the thread name in the title and the reply in the body, and the result is still a valid payload', () => {
      const p = withPushWords(reply(), { thread: 'General', text: 'The build passed.' })
      expect(p.notification).toMatchObject({ title: 'General', body: 'The build passed.', navigate: '/t/general' })
      expect(PushPayload.safeParse(p).success).toBe(true)
    })

    it('hides passwords, bearer tokens and keys, as the full redactor does', () => {
      const p = withPushWords(reply(), {
        text:
          'Login is password: hunter2 and the header is Authorization: Bearer abcDEF123456789 and API_KEY=sk_' +
          'live_abcdef123456',
      })
      for (const secret of ['hunter2', 'abcDEF123456789', 'sk_' + 'live_abcdef123456'])
        expect(p.notification.body, secret).not.toContain(secret)
    })

    it('hides a link code that a line break splits from its colon, because it flattens before it redacts', () => {
      const p = withPushWords(reply(), { text: 'here: talos-link:\nhost.example.com/conn/SECRETTOKEN ok' })
      expect(p.notification.body).not.toContain('SECRETTOKEN')
      const joined = withPushWords(reply(), { text: 'talos-link:host.example.com/conn/\u200DSECRETTOKEN' })
      expect(joined.notification.body).not.toContain('SECRETTOKEN')
    })

    it('shows hidden and direction-changing characters, and hides a link code', () => {
      const p = withPushWords(reply(), { text: 'a‮b talos-link:host.example.com/abc/secrettoken' })
      expect(p.notification.body).toContain('U+202E')
      expect(p.notification.body).not.toContain('‮')
      expect(p.notification.body).not.toContain('secrettoken')
    })

    it('leaves the fixed text alone when there are no words, and for anything that is not a reply', () => {
      expect(withPushWords(reply(), { text: ' \n\t ' })).toEqual(reply())
      const card = buildPushPayload(
        { template: 'needs_you', thread_id: 'general', card_id: 'c_01JABCDEFGHJKMNPQRSTVWXYZ0' },
        cfg,
      )
      expect(withPushWords(card, { text: 'approve me' })).toEqual(card)
    })
  })
})

describe('quiet window', () => {
  const D = (s: string) => new Date(s)

  describe('isQuiet', () => {
    it('window that wraps midnight', () => {
      const qw = { start: '22:00', end: '06:00' }
      expect(isQuiet(D('2026-10-28T21:59:00Z'), qw, 'UTC')).toBe(false)
      expect(isQuiet(D('2026-10-28T22:00:00Z'), qw, 'UTC')).toBe(true)
      expect(isQuiet(D('2026-10-28T23:59:00Z'), qw, 'UTC')).toBe(true)
      expect(isQuiet(D('2026-10-29T00:00:00Z'), qw, 'UTC')).toBe(true)
      expect(isQuiet(D('2026-10-29T05:59:00Z'), qw, 'UTC')).toBe(true)
      expect(isQuiet(D('2026-10-29T06:00:00Z'), qw, 'UTC')).toBe(false)
    })

    it('start == end means off', () => {
      expect(isQuiet(new Date('2026-10-28T03:00:00Z'), { start: '08:00', end: '08:00' }, 'UTC')).toBe(false)
    })
    it('is DST-safe across the autumn fall-back (Europe/Berlin, 2026-10-25)', () => {
      const qw = { start: '22:00', end: '06:00' }
      // 04:59Z on 10-25 is 06:59 CET... check both sides of the 03:00 -> 02:00 repeat
      expect(localMinutes(D('2026-10-25T00:30:00Z'), 'Europe/Berlin')).toBe(2 * 60 + 30) // CEST
      expect(localMinutes(D('2026-10-25T01:30:00Z'), 'Europe/Berlin')).toBe(2 * 60 + 30) // CET, the repeated hour
      expect(isQuiet(D('2026-10-25T01:30:00Z'), qw, 'Europe/Berlin')).toBe(true)
      expect(isQuiet(D('2026-10-25T04:59:00Z'), qw, 'Europe/Berlin')).toBe(true) // 05:59 CET
      expect(isQuiet(D('2026-10-25T05:00:00Z'), qw, 'Europe/Berlin')).toBe(false) // 06:00 CET
    })
  })

  describe('nextQuietEnd', () => {
    it('works in a DST zone on the spring-forward night (America/New_York, 2027-03-14)', () => {
      // 22:00 EST 03-13 = 03:00Z 03-14; clocks jump 02:00 -> 03:00 EDT at 07:00Z; 06:00 EDT = 10:00Z
      const end = nextQuietEnd(D('2027-03-14T03:30:00Z'), { start: '22:00', end: '06:00' }, 'America/New_York')
      expect(end.toISOString()).toBe('2027-03-14T10:00:00.000Z')
    })
  })
})

describe('models card expiry', () => {
  // relay_expires_at: the relay's own expiry beside a card, outside its binding (bug hunt relay #12).
  const base = Card.parse({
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
    fields: [],
    attachments: [],
    payload: {},
    payload_hash: `sha256:${'0'.repeat(64)}`,
    state: 'pending',
    created_at: '2026-11-10T10:00:00.000Z',
    expires_at: '2026-11-10T10:10:00.000Z',
  })

  describe('relay_expires_at', () => {
    it('is kept by the schema, outside the binding, and read first by cardExpiryMs', () => {
      const c = Card.parse({ ...base, relay_expires_at: '2026-11-10T10:25:00.000Z' })
      expect(c.relay_expires_at).toBe('2026-11-10T10:25:00.000Z')
      expect(bindingFrom(c)).toEqual(bindingFrom(base))
      expect(cardExpiryMs(c)).toBe(Date.parse('2026-11-10T10:25:00.000Z'))
    })
    it('falls back to expires_at when absent or unreadable', () => {
      expect(cardExpiryMs(base)).toBe(Date.parse(base.expires_at))
      const junk = Card.parse({ ...base, relay_expires_at: 'soon' })
      expect(junk.relay_expires_at).toBeUndefined()
      expect(cardExpiryMs(junk)).toBe(Date.parse(base.expires_at))
    })
  })
})

// made up, and put together here so no scanner takes them for real ones
const fake = 'q7Zk'.repeat(3)
const stripe = ['sk', 'live', 'aB3dEFg7Hj9K'.repeat(2)].join('_')
const pem = (edge: string) => `-----${edge} ${'PRIVATE'} KEY-----`
it.each([
  ['a named password', `password: ${fake}`],
  ['an env line', `DB_PASSWORD=${fake}`],
  ['a database address', `postgres://user:${fake}@db.example.com/app`],
  ['a token in a link', `https://example.com/a?token=${fake}`],
  ['a password in words', `wifi password is blue ${fake}\nyour PIN: ${fake}\nthe code is\n${fake}`],
  ['an AWS secret key', `use ${fake}/${fake}+${fake}Ab12 now`],
  ['a private key block', `${pem('BEGIN')}\n${fake}\n${pem('END')}`],
  ['a key broken by a line end', `${stripe.slice(0, 20)}\n${stripe.slice(20)}`],
  ['a key broken by a space', `${stripe.slice(0, 12)} ${stripe.slice(12)}`],
  ['a key in short lines', stripe.match(/.{1,15}/g)?.join('\n') ?? ''],
])('no piece of %s reaches a name', (_, text) => {
  const left = withoutKeys(text)
  for (const secret of [fake, stripe])
    for (let i = 0; i + 6 <= secret.length; i++) expect(left).not.toContain(secret.slice(i, i + 6))
})

it('a message that says a password, a PIN, a code or a sign-in link names nothing; one that only mentions them does', () => {
  for (const said of [
    'wifi password is blue horse 42',
    'my PIN is 8841',
    'Your code is 482913',
    'open https://example.com/magic/abc',
    'my password:\nblue horse',
  ])
    expect(withoutKeys(said), said).toBe('')
  for (const plain of ['Compare password managers for a family', 'Review the code in my project', 'Taxes 2026'])
    expect(withoutKeys(plain)).toBe(plain)
})
