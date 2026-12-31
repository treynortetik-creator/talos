// What a push says and counts, and when it is held.

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  badgeCount,
  bindingFrom,
  buildApnsBody,
  buildPushPayload,
  Card,
  isQuiet,
  localMinutes,
  markdownToPlain,
  PUSH_TEMPLATES,
  type PushConfig,
  payloadHash,
  REPLY_OUTCOMES,
  sentFileType,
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

  it('keeps message, card and private thread text off the lock screen', () => {
    const text = 'Private note'
    for (const template of ['reply', 'needs_you'] as const) {
      const intent = { template, thread_id: 'secret_plan', card_id: CARD, text, message_text: text, title: text }
      Object.assign(intent, { card_title: text, sender: text, subject: text, summary: text })
      const payload = buildPushPayload(intent, config)
      for (const wire of [payload, buildApnsBody(payload)]) {
        expect(JSON.stringify(wire)).not.toContain(text)
        expect(JSON.stringify(wire)).not.toContain('Q3 layoffs plan')
      }
    }
  })
  it('has every body it can build on the Mac list of phrases a banner may carry', () => {
    const mac = new URL('../../../apps/desktop/Sources/TalosDesktopCore/NotificationPolicy.swift', import.meta.url)
    const src = readFileSync(mac, 'utf8')
    const rules = src.slice(src.indexOf('phrasePatterns')).split('\n  ]')[0]
    const list = Array.from(rules.matchAll(/#"(.+?)"#/g), (m) => new RegExp(m[1]))
    expect(list.some((r) => r.test('Relay storage is nearly full'))).toBe(true)
    const ofs = REPLY_OUTCOMES.map((outcome) => ({ template: 'reply' as const, outcome }))
    for (const i of [...PUSH_TEMPLATES.map((template) => ({ template })), ...ofs])
      for (const x of [{}, { thread_id: 'general', count: 2, replies: 3, cards: 1, time: '09:30' }]) {
        const body = buildPushPayload({ ...i, ...x }, config).notification.body
        expect(list.some((r) => r.test(body)) ? '' : body).toBe('')
      }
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
      ...{ supported: true, supervisor_online, governor: { state: 'ok' }, at: SINCE },
      threads: ids.map((thread_id) => ({ thread_id, state: 'live', needs_you: { kind: 'sign in', since: SINCE } })),
    })
  const count = (o: Partial<Parameters<typeof badgeCount>[0]>) =>
    badgeCount({ cards: [], unread: {}, threads, mac_online: true, ...o }, now)

  it('never on top of a card in the same thread, a card that was altered included; an expired card covers nothing', () => {
    const wait = { workers: workers(['general']) }
    expect(count({ ...wait, cards: [signed] })).toBe(1)
    expect(count({ ...wait, cards: [signed], unread: { general: 2 } })).toBe(3) // as before: the card and the unread
    expect(count({ ...wait, cards: [{ ...signed, title: 'Something else' } as typeof signed] })).toBe(0) // under "Can't verify"
    expect(count({ ...wait, cards: [{ ...signed, expires_at: '2026-10-28T15:59:00.000Z' } as never] })).toBe(1)
    expect(count({ workers: workers(['trip']), cards: [signed] })).toBe(2) // another thread's card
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
})

describe('quiet window', () => {
  const D = (s: string) => new Date(s)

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

it('a link keeps its words when they are code', () => {
  expect(markdownToPlain('See [`foo.ts`](https://x.y)')).toBe('See foo.ts (https://x.y)')
})

it.each(['a.docx', 'a.xls', 'a.pptx', 'a.csv'])('%s is one of the Docs under Files', (name) => {
  expect(sentFileType({ kind: 'file', mime: 'application/octet-stream', name })).toBe('docs')
})

const fake = 'q7Zk'.repeat(3)
const stripe = ['sk', 'live', 'aB3dEFg7Hj9K'.repeat(2)].join('_')
const pem = (edge: string) => `-----${edge} ${'PRIVATE'} KEY-----`
it.each([
  ['a database address', `postgres://user:${fake}@db.example.com/app`],
  ['a private key block', `${pem('BEGIN')}\n${fake}\n${pem('END')}`],
  ['a key broken by a line end', `${stripe.slice(0, 20)}\n${stripe.slice(20)}`],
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
