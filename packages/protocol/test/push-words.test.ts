// Real words for a browser push: the thread name and a one-line preview, inside the limits the service worker's parser has.
import { describe, expect, it } from 'vitest'
import {
  buildPushPayload,
  linkWords,
  markdownToPlain,
  normalizeNoticeText,
  PUSH_BODY_MAX,
  PushPayload,
  redactLinkCodes,
  richContentFor,
  withPushWords,
} from '../src/index.ts'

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

  it('never splits an emoji when it cuts, and stays inside the limit counted the way the schema counts', () => {
    const p = withPushWords(reply(), { text: '\u{1F600}'.repeat(200) })
    expect(p.notification.body.length).toBeLessThanOrEqual(PUSH_BODY_MAX)
    expect(PushPayload.safeParse(p).success).toBe(true)
    expect([...p.notification.body.replace('…', '')].every((c) => c === '\u{1F600}')).toBe(true)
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

  it('keeps the shared link-code redactor strict, so the card text a phone signs a hash of is unchanged', () => {
    const text = 'Send the draft; talos-link: is the scheme, then talos-link:\nNext paragraph'
    expect(redactLinkCodes(text)).toBe(text)
    expect(richContentFor({ kind: 'card', text }).b).toBe(normalizeNoticeText(text))
    expect(redactLinkCodes('talos-link:host.example.com/c/TOKEN')).toBe('talos-link:[redacted]')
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
