// A message or comment longer than the 280-character summary reaches the agent whole, in `body` (#2060): up to 4,000
// characters, and when the text was cut anywhere the body ends with a plain marker saying so and where the rest is. The
// summary stays the short line the apps list. An event with a short text carries no body at all.
import { NormalizedEvent } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { getIntegration } from '../../src/index.ts'
import { conn, fixture, raw } from '../wp3/helpers.ts'

const words = (n: number) => {
  let s = ''
  for (let i = 0; s.length < n; i++) s += `word${i} `
  return s.slice(0, n).trimEnd()
}
const MARK = /\(message cut at (\d+) characters; the full text is in ([^)]+)\)$/

const slack = getIntegration('slack')
const sc = conn({ integration: 'slack', thread: 'work', work: true, extra: { owner_slack_id: 'U0OWNER001' } })
const bc = conn({
  integration: 'slack',
  thread: 'work',
  work: true,
  extra: { identity: 'bot', bot_user_id: 'U0BOT00001' },
})
const slackBody = (over: Record<string, unknown>, bot = false) =>
  JSON.stringify({
    type: 'event_callback',
    team_id: 'T0EXAMPLE1',
    api_app_id: 'A0EXAMPLE1',
    event_id: 'Ev0LONG0001',
    authorizations: [{ team_id: 'T0EXAMPLE1', user_id: bot ? 'U0BOT00001' : 'U0OWNER001', is_bot: bot }],
    event: { type: 'message', user: 'U0SENDER01', ts: '1792940399.000200', ...over },
  })
const KINDS = [
  ['a DM', { channel: 'D0EXAMPLE01', channel_type: 'im' }, 'slack.dm', ''],
  ['a group DM', { channel: 'G0EXAMPLE01', channel_type: 'mpim' }, 'slack.mpim', ''],
  ['a mention', { channel: 'C0EXAMPLE01', channel_type: 'channel' }, 'slack.mention', '<@U0OWNER001> '],
] as const

describe('slack text longer than the summary', () => {
  for (const [name, ch, kind, lead] of KINDS) {
    it(`${name} of 3,000 characters is whole in body; the summary stays under 280`, async () => {
      const text = words(3000)
      const [e] = await slack.normalize(raw(slackBody({ ...ch, text: `${lead}${text}` })), sc)
      expect(e?.kind).toBe(kind)
      expect(e?.summary.length).toBeLessThanOrEqual(280)
      expect(e?.body).toContain(text.slice(-200))
      expect(e?.body).toContain('word0 word1 word2')
      expect(e?.body).not.toMatch(MARK)
      expect(e && NormalizedEvent.safeParse(e).success).toBe(true)
    })
    it(`${name} of 6,000 characters is cut at 4,000 and says so, with the channel and ts`, async () => {
      const [e] = await slack.normalize(raw(slackBody({ ...ch, text: `${lead}${words(6000)}` })), sc)
      const m = e?.body?.match(MARK)
      expect(m?.[1]).toBe('4000')
      expect(m?.[2]).toBe(`Slack, channel ${ch.channel}, ts 1792940399.000200`)
      expect(e?.body?.length).toBeLessThanOrEqual(4300)
      expect(e && NormalizedEvent.safeParse(e).success).toBe(true)
    })
  }
  it('a bot DM of 3,000 characters is whole too', async () => {
    const [e] = await slack.normalize(
      raw(slackBody({ channel: 'D0EXAMPLE01', channel_type: 'im', text: words(3000) }, true)),
      bc,
    )
    expect(e?.kind).toBe('slack.bot_dm')
    expect(e?.body).toContain('word0 ')
    expect(e?.body?.length).toBeGreaterThan(2990)
  })
  it('a short message has no body: the event is what it was', async () => {
    const [e] = await slack.normalize(raw(fixture('slack/fixtures/dm.json')), sc)
    expect(e?.body).toBeUndefined()
    expect('body' in (e ?? {})).toBe(false)
  })
  it('keeps the line breaks of a long message', async () => {
    const text = `first line\n\n\n\nsecond line ${words(400)}`
    const [e] = await slack.normalize(raw(slackBody({ channel: 'D0EXAMPLE01', channel_type: 'im', text })), sc)
    expect(e?.body).toContain('first line\n\nsecond line')
    expect(e?.summary).not.toContain('\n')
  })
})

describe('the other integrations that carry message text', () => {
  it('gmail: forwarded mail of 4,000 characters is cut at the script limit and says so', async () => {
    const gmail = getIntegration('gmail')
    const item = (text: string, forwarded: boolean) => ({
      message_id: `m${text.length}${forwarded}`,
      from: 'Alex Example <alex@example.com>',
      subject: 'Plan',
      date: '2026-10-28T14:00:00.000Z',
      text,
      forwarded,
    })
    const [mid, full, preview] = await Promise.all([
      gmail.normalize(raw(JSON.stringify({ items: [item(words(2500), true)] })), conn({ integration: 'gmail' })),
      gmail.normalize(raw(JSON.stringify({ items: [item(words(4000), true)] })), conn({ integration: 'gmail' })),
      gmail.normalize(raw(JSON.stringify({ items: [item(words(300), false)] })), conn({ integration: 'gmail' })),
    ]).then((r) => r.map((x) => x[0]))
    expect(mid?.body).toContain(words(2500).slice(-100))
    expect(mid?.body).not.toMatch(MARK)
    expect(mid?.summary.length).toBeLessThanOrEqual(280)
    expect(full?.body?.match(MARK)?.[1]).toBe('4000')
    // the script's inbox preview is 300 characters by design: the agent is told it is a preview
    expect(preview?.body?.match(MARK)?.[1]).toBe('300')
    for (const e of [mid, full, preview]) expect(e && NormalizedEvent.safeParse(e).success).toBe(true)
  })

  it('jira: an automation comment and an admin-webhook comment are whole; a 6,000-character one is cut', async () => {
    const jira = getIntegration('jira')
    const jc = conn({ integration: 'jira', extra: { site: 'example.atlassian.net' } })
    const auto = (comment: string) =>
      jira.normalize(
        raw(JSON.stringify({ kind: 'comment', initiator: 'Alex', issue: { key: 'PROJ-1', summary: 'Fix' }, comment })),
        jc,
      )
    const [a] = await auto(words(3000))
    expect(a?.body).toContain(words(3000).slice(-100))
    expect(a?.summary.length).toBeLessThanOrEqual(280)
    const [c] = await auto(words(6000))
    expect(c?.body?.match(MARK)?.[1]).toBe('4000')
    const [h] = await jira.normalize(
      raw(
        JSON.stringify({
          webhookEvent: 'comment_created',
          issue: { key: 'PROJ-1', fields: { summary: 'Fix' } },
          user: { displayName: 'Alex' },
          comment: { body: words(3000) },
        }),
      ),
      jc,
    )
    expect(h?.body).toContain(words(3000).slice(-100))
    expect(h?.summary.length).toBeLessThanOrEqual(280)
    expect(h && NormalizedEvent.safeParse(h).success).toBe(true)
  })

  it('linear: a comment is whole; a 6,000-character one is cut', async () => {
    const linear = getIntegration('linear')
    const lc = conn({ integration: 'linear' })
    const hook = (body: string) =>
      linear.normalize(
        raw(
          JSON.stringify({
            type: 'Comment',
            action: 'create',
            actor: { name: 'Alex' },
            data: { id: 'c1', body, issue: { title: 'Fix' } },
            createdAt: '2026-10-28T14:00:00.000Z',
          }),
          { 'linear-delivery': `d${body.length}` },
        ),
        lc,
      )
    const [a] = await hook(words(3000))
    expect(a?.body).toContain(words(3000).slice(-100))
    expect(a?.summary.length).toBeLessThanOrEqual(280)
    const [b] = await hook(words(6000))
    expect(b?.body?.match(MARK)?.[1]).toBe('4000')
  })

  it('github: a mention comment is whole; a 6,000-character one is cut', async () => {
    const github = getIntegration('github')
    const gc = conn({ integration: 'github', extra: { login: 'alex-example' } })
    const hook = (body: string) =>
      github.normalize(
        raw(
          JSON.stringify({
            action: 'created',
            repository: { full_name: 'example/repo' },
            issue: { title: 'Bug', number: 3, html_url: 'https://github.com/example/repo/issues/3' },
            comment: { body: `@alex-example ${body}`, user: { login: 'sam' } },
          }),
          { 'x-github-event': 'issue_comment', 'x-github-delivery': `g${body.length}` },
        ),
        gc,
      )
    const [a] = await hook(words(3000))
    expect(a?.kind).toBe('github.mention')
    expect(a?.body).toContain(words(3000).slice(-100))
    const [b] = await hook(words(6000))
    expect(b?.body?.match(MARK)?.[1]).toBe('4000')
  })

  it('generic: a long message field is whole; a 6,000-character one is cut', async () => {
    const generic = getIntegration('generic')
    const gc = conn({ integration: 'generic' })
    const [a] = await generic.normalize(raw(JSON.stringify({ title: 'Alert', message: words(3000) })), gc)
    expect(a?.body).toContain(words(3000).slice(-100))
    expect(a?.summary.length).toBeLessThanOrEqual(280)
    const [b] = await generic.normalize(raw(JSON.stringify({ title: 'Alert', message: words(6000) })), gc)
    expect(b?.body?.match(MARK)?.[1]).toBe('4000')
    const [s] = await generic.normalize(raw(JSON.stringify({ title: 'Alert', message: 'short' })), gc)
    expect(s?.body).toBeUndefined()
  })

  it('generic: a top-level JSON string or array is whole too; a 6,000-character one is cut', async () => {
    const generic = getIntegration('generic')
    const gc = conn({ integration: 'generic' })
    const [a] = await generic.normalize(raw(JSON.stringify(words(3000))), gc)
    expect(a?.body).toContain(words(3000).slice(-100))
    expect(a?.summary.length).toBeLessThanOrEqual(280)
    const [l] = await generic.normalize(raw(JSON.stringify([{ text: words(3000) }])), gc)
    expect(l?.body).toContain(words(3000).slice(-100))
    const [b] = await generic.normalize(raw(JSON.stringify(words(6000))), gc)
    expect(b?.body?.match(MARK)?.[1]).toBe('4000')
  })

  it('rss: a long item summary is whole; a 6,000-character one is cut', async () => {
    const rss = getIntegration('rss')
    const rc = conn({ integration: 'rss' })
    const item = (summary: string) =>
      raw(JSON.stringify({ title: 'Post', guid: `g${summary.length}`, link: 'https://example.com/p', summary }))
    const [a] = await rss.normalize(item(words(3000)), rc)
    expect(a?.body).toContain(words(3000).slice(-100))
    const [b] = await rss.normalize(item(words(6000)), rc)
    expect(b?.body?.match(MARK)?.[1]).toBe('4000')
  })
})
