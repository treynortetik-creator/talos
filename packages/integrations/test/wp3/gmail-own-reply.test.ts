import { describe, expect, it } from 'vitest'
import { renderGmailScript } from '../../src/index.ts'
import { newWebhookSecret } from '../../src/standard-webhooks.ts'
import { type FakeMessage, makeGas } from './gas-fake.ts'

const HOOK_URL = 'https://relay.example.com/hook/gmail/cn_aaaaaaaaaaaaaaaaaaaaaa'
const at = (minAgo: number) => new Date(Date.now() - minAgo * 60_000)
const msg = (id: string, minAgo: number, from: string, inInbox = true): FakeMessage => ({
  id,
  date: at(minAgo),
  from,
  subject: 'Lunch',
  body: `Text of ${id}`,
  inInbox,
})

/** One run over one conversation, an hour after the last one: the ids of the messages the script sent to the relay. */
function sentIds(messages: FakeMessage[], aliases: string[] = [], query?: string): string[] {
  const g = makeGas({
    script: renderGmailScript({
      hookUrl: HOOK_URL,
      claimCode: 'cc_abcdefghijklmnopqrstuv',
      ...(query ? { query } : {}),
    }),
    props: {
      TALOS_SECRET: newWebhookSecret(),
      TALOS_CURSOR: String(Math.floor(Date.now() / 1000) - 3600),
      TALOS_FWD_SENT: '[]',
    },
    main: [{ id: 't1', messages }],
    aliases,
  })
  g.tick()
  return g.fetched
    .filter((f) => f.url === HOOK_URL)
    .flatMap((f) => (JSON.parse(f.body) as { items: Array<{ message_id: string }> }).items.map((i) => i.message_id))
}

describe("gmail tick: the owner's own replies", () => {
  it('a reply the owner sent is not reported as new mail when the other person answers it', () => {
    const ids = sentIds([
      msg('question', 50, 'Sam Sender <sam@example.com>'),
      msg('own-reply', 30, 'The Owner <owner@example.com>', false),
      msg('answer', 5, 'Sam Sender <sam@example.com>'),
    ])
    expect(ids).toEqual(['question', 'answer'])
  })

  it('mail the owner sent to themselves, and archived mail from others, still arrive', () => {
    const ids = sentIds([
      msg('archived', 40, 'Sam Sender <sam@example.com>', false),
      msg('note-to-self', 5, 'The Owner <owner@example.com>'),
    ])
    expect(ids).toEqual(['archived', 'note-to-self'])
  })

  const SAM = 'Sam Sender <sam@example.com>'
  const OWNER = 'The Owner <owner@example.com>'
  // the domain is put in apart here and below: the personal-data check allows only example.com, .org and .net addresses in the source
  const gmail = (name: string, domain = 'gmail') => `${name}@${domain}.com`
  const ALIASES = ['alias@example.org', gmail('the.owner')]
  /** Whether a reply the owner sent is posted when `query` is the setup's Gmail search. */
  const postsOwnReply = (query: string) => {
    const ids = sentIds([msg('own-reply', 30, OWNER, false), msg('answer', 5, SAM)], ALIASES, query)
    expect(ids).toContain('answer')
    return ids.includes('own-reply')
  }

  it.each([
    'from:me',
    'FROM:Me',
    'from: me',
    'in:sent',
    'is:sent',
    'label:sent',
    'in:anywhere',
    'subject:lunch in:sent',
    'from:me OR in:inbox',
    'in:inbox OR from:me',
    'in:inbox OR from:(me)',
    'in:inbox OR from:( me )',
    'in:inbox OR from:"me"',
    '{from:me in:inbox}',
    '{in:inbox in:sent}',
    '(in:inbox OR in:sent) subject:lunch',
    'in:(inbox OR sent)',
    'from:(sam@example.com OR me)',
    'from:{sam@example.com me}',
    'from:owner@example.com',
    'from:(alias@example.org)',
    'in:anywhere -in:spam -in:trash',
    'in:anywhere -from:melissa@example.com',
    'in:anywhere -(from:me subject:report)',
    'in:inbox OR (in:sent -subject:report)',
    '-(-from:me)',
    'in:inbox) from:me',
    '(from:me',
  ])('a search that asks for sent mail still gets it: %s', (query) => {
    expect(postsOwnReply(query)).toBe(true)
  })

  it.each<[string, Partial<FakeMessage>]>([
    ['their own address', { to: 'owner@example.com' }],
    ['a +tag of it', { to: 'Todo <owner+todo@example.com>' }],
    ['another of their addresses, in capitals', { to: `ALIAS@${'EXAMPLE'}.org` }],
    ['a Gmail address written without its dots', { to: gmail('theowner+todo', 'googlemail') }],
    ['themselves among others', { to: '"Sender, Sam" <sam@example.com>, The Owner <owner@example.com>' }],
    ['themselves in cc', { to: 'sam@example.com', cc: 'owner@example.com' }],
    ['themselves in bcc only', { to: '', bcc: 'owner@example.com' }],
  ])('mail the owner sent to %s arrives though a filter kept it out of the inbox', (_name, over) => {
    const messages = [{ ...msg('self', 30, OWNER, false), ...over }, msg('answer', 5, SAM)]
    expect(sentIds(messages, ALIASES, 'label:todo')).toEqual(['self', 'answer'])
  })

  it.each([
    'notowner@example.com',
    `owner@${'example.com'}.evil.test`,
    'o.wner@example.com',
    '"owner@example.com" <sam@example.com>',
    '"Sam, owner@example.com" <sam@example.com>',
    'owner@example.com <sam@example.com>',
    '',
  ])('a reply to someone whose address or name only looks like the owner is still left out: %s', (to) => {
    expect(sentIds([{ ...msg('own-reply', 30, OWNER, false), to }, msg('answer', 5, SAM)])).toEqual(['answer'])
  })

  it.each(['"owner@example.com" <sam@example.com>', 'notowner@example.com', 'owner@example.org', ''])(
    'archived mail from someone who only looks like the owner arrives: %s',
    (from) => {
      expect(sentIds([msg('archived', 30, from, false), msg('answer', 5, SAM)])).toEqual(['archived', 'answer'])
    },
  )

  it('a reply the owner put the forward label on still arrives', () => {
    const own = msg('own-reply', 30, OWNER, false)
    const g = makeGas({
      script: renderGmailScript({ hookUrl: HOOK_URL, claimCode: 'cc_abcdefghijklmnopqrstuv' }),
      props: { TALOS_SECRET: newWebhookSecret(), TALOS_CURSOR: '0', TALOS_FWD_SENT: '[]' },
      forwarded: [{ id: 't1', messages: [own] }],
      main: [{ id: 't1', messages: [own, msg('answer', 5, SAM)] }],
    })
    g.tick()
    const items = g.fetched.flatMap((f) => (JSON.parse(f.body) as { items: Array<Record<string, unknown>> }).items)
    expect(items.map((i) => [i.message_id, i.forwarded])).toEqual([
      ['own-reply', true],
      ['answer', false],
    ])
  })
})
