// #1812 part 2b: the checks before a reply and the one chat.postMessage fetch. The token is read inside the send, into the
// Authorization header only: it is in no answer, log line, notice or config write.
import { describe, expect, test } from 'bun:test'
import type { SecretStore, SlackBotConnectionT } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { SlackBots, type SlackReplyStatus } from '../src/slack-bots.ts'
import { REPLY_SENTENCES, SLACK_POST_URL } from '../src/slack-send.ts'

const CONN = 'cn_0123456789abcdefghijAB'
const THREAD = 'th_0123456789abcdef012345'
const SENTINEL = 'xox' + 'b-1234567890-sentinelSECRETvalue0001'
const SERVICE = 'talos-slack-bot'
const bot = (over: Partial<SlackBotConnectionT> = {}): SlackBotConnectionT => ({
  name: 'Support bot',
  thread: THREAD,
  status: 'active',
  bot_user_id: 'U0BOT0001',
  bot_app_id: 'A0APP0001',
  team_id: 'T0TEAM001',
  ...over,
})
const WANT = { team_id: 'T0TEAM001', bot_user_id: 'U0BOT0001' }
const POST = { channel: 'D0123ABCD', text: 'hello there', ...WANT }

type Reply = Response | Error
function rig(o: { config?: Record<string, { name: string; status: SlackReplyStatus }> } = {}) {
  const clock = fakeClock('2031-03-05T10:00:00.000Z')
  const items = new Map<string, string>([
    [`${SERVICE}\u0000${CONN}`, JSON.stringify({ token: SENTINEL, user_id: 'U0BOT0001', team_id: 'T0TEAM001' })],
  ])
  const store = {
    backend: 'file_0600',
    strength: 'file',
    get: async (s: string, a: string) => items.get(`${s}\u0000${a}`),
    set: async (s: string, a: string, v: string) => void items.set(`${s}\u0000${a}`, v),
    delete: async (s: string, a: string) => void items.delete(`${s}\u0000${a}`),
    has: async (s: string, a: string) => items.has(`${s}\u0000${a}`),
  } as SecretStore
  const state = {
    relay: bot() as SlackBotConnectionT | 'gone' | Error,
    posts: [] as Reply[],
    auth: { ok: true, user_id: 'U0BOT0001', team_id: 'T0TEAM001', user: 'talos_bot', team: 'Acme' } as Record<
      string,
      unknown
    >,
  }
  const calls = { get: 0, fetch: [] as Array<{ url: string; auth: string | null; body: string }> }
  const logs: string[] = []
  const notices: string[] = []
  const writes: unknown[] = []
  let config = o.config
  const bots = new SlackBots({
    http: {
      listSlackBots: async () => [],
      getSlackBot: async () => {
        calls.get++
        if (state.relay instanceof Error) throw state.relay
        return state.relay === 'gone' ? { kind: 'gone' as const } : { kind: 'found' as const, bot: state.relay }
      },
    },
    store: async () => store,
    fetch: (async (url: string, init: RequestInit) => {
      calls.fetch.push({ url, auth: new Headers(init.headers).get('authorization'), body: String(init.body ?? '') })
      if (url.endsWith('/auth.test')) return Response.json(state.auth)
      const next = state.posts.shift() ?? Response.json({ ok: true })
      if (next instanceof Error) throw next
      return next
    }) as never,
    clock,
    notice: (text) => void notices.push(text),
    log: { warn: (m, f) => logs.push(JSON.stringify({ m, f })), info: (m, f) => logs.push(JSON.stringify({ m, f })) },
    status: {
      read: () => config,
      write: (n) => {
        config = n
        writes.push(structuredClone(n))
      },
    },
  })
  bots.onReady(['slack-bot-read/1'])
  return {
    bots,
    clock,
    items,
    calls,
    state,
    logs,
    notices,
    writes,
    config: () => config,
    setConfig: (c: typeof config) => {
      config = c
    },
  }
}
/** The start refresh (it checks the token with auth.test) has finished, and what it did is forgotten: tests count only their own calls. */
async function rigged(o: Parameters<typeof rig>[0] = {}) {
  const r = rig(o)
  await r.bots.idle()
  r.calls.fetch.length = 0
  r.calls.get = 0
  r.logs.length = 0
  r.notices.length = 0
  r.writes.length = 0
  return r
}
const everything = (r: ReturnType<typeof rig>, ...answers: unknown[]) =>
  JSON.stringify([answers, r.logs, r.notices, r.writes])
const ok = (j: unknown = { ok: true }, init: ResponseInit = {}) => Response.json(j, init)
const waitTimers = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
  await new Promise((r) => setTimeout(r, 5))
}

describe('the checks before a reply', () => {
  test('a relay that does not list slack-bot-read/1: "Update your relay first." and no call', async () => {
    const r = await rigged()
    r.bots.onReady(['other/1'])
    expect(await r.bots.prepareReply(CONN, WANT)).toEqual({ ok: false, say: 'Update your relay first.' })
    expect(r.calls.get).toBe(0)
  })

  test('a connection the relay says is gone (the exact 404) loses its token and its status row', async () => {
    const r = await rigged({ config: { [CONN]: { name: 'Support bot', status: 'set' } } })
    r.state.relay = 'gone'
    expect(await r.bots.prepareReply(CONN, WANT)).toEqual({ ok: false, say: REPLY_SENTENCES.removed })
    expect(r.items.size).toBe(0)
    expect(r.config()).toEqual({})
  })

  test('any other failure to ask the relay leaves the token alone and refuses', async () => {
    const r = await rigged()
    r.state.relay = new Error('boom')
    const a = await r.bots.prepareReply(CONN, WANT)
    expect(a.ok).toBe(false)
    expect(r.items.size).toBe(1)
  })

  test('a paused connection is refused', async () => {
    const r = await rigged()
    r.state.relay = bot({ status: 'paused' })
    expect(await r.bots.prepareReply(CONN, WANT)).toEqual({ ok: false, say: REPLY_SENTENCES.paused })
  })

  test.each(['bot_user_id', 'bot_app_id', 'team_id'] as const)('%s not learned yet: refused', async (k) => {
    const r = await rigged()
    r.state.relay = bot({ [k]: null })
    expect(await r.bots.prepareReply(CONN, WANT)).toEqual({ ok: false, say: REPLY_SENTENCES.notLearned })
  })

  test('no token saved: refused', async () => {
    const r = await rigged()
    r.items.clear()
    expect(await r.bots.prepareReply(CONN, WANT)).toEqual({ ok: false, say: REPLY_SENTENCES.noToken })
  })

  test('a relay that learned another bot or workspace than the token: invalid, the owner told once, refused', async () => {
    for (const other of [{ bot_user_id: 'U0OTHER99' }, { team_id: 'T0OTHER99' }]) {
      const r = await rigged({ config: { [CONN]: { name: 'Support bot', status: 'set' } } })
      r.state.relay = bot(other)
      expect(await r.bots.prepareReply(CONN, WANT)).toEqual({ ok: false, say: REPLY_SENTENCES.invalid })
      expect(r.config()?.[CONN]?.status).toBe('invalid')
      await r.bots.prepareReply(CONN, WANT)
      expect(r.notices.length).toBe(1)
      expect(r.notices[0]).toContain('talos-app slack bot-token')
    }
  })

  test('a message for another bot or workspace than the saved token is refused and nothing is marked invalid', async () => {
    const r = await rigged({ config: { [CONN]: { name: 'Support bot', status: 'set' } } })
    for (const want of [
      { ...WANT, team_id: 'T0OTHER99' },
      { ...WANT, bot_user_id: 'U0OTHER99' },
    ])
      expect(await r.bots.prepareReply(CONN, want)).toEqual({ ok: false, say: REPLY_SENTENCES.otherBot })
    expect(r.config()?.[CONN]?.status).toBe('set')
  })

  test('a status of invalid in config.json refuses, even before this process has checked the token', async () => {
    const r = await rigged()
    r.setConfig({ [CONN]: { name: 'Support bot', status: 'invalid' } })
    expect(await r.bots.prepareReply(CONN, WANT)).toEqual({ ok: false, say: REPLY_SENTENCES.invalid })
  })

  test('everything in order: the connection name and thread', async () => {
    const r = await rigged()
    expect(await r.bots.prepareReply(CONN, WANT)).toEqual({ ok: true, name: 'Support bot', thread: THREAD })
  })
})

describe('sending', () => {
  test('one chat.postMessage with the token in the Authorization header only; a DM has no thread_ts', async () => {
    const r = await rigged()
    expect(await r.bots.send(CONN, POST)).toEqual({ kind: 'sent' })
    const f = r.calls.fetch
    expect(f.length).toBe(1)
    expect(f[0]?.url).toBe(SLACK_POST_URL)
    expect(f[0]?.auth).toBe(`Bearer ${SENTINEL}`)
    expect(JSON.parse(f[0]?.body ?? '')).toEqual({ channel: 'D0123ABCD', text: 'hello there', parse: 'none' })
    expect(f[0]?.body).not.toContain('sentinelSECRET')
  })

  test('a thread reply carries thread_ts', async () => {
    const r = await rigged()
    await r.bots.send(CONN, { ...POST, channel: 'C0123ABCD', thread_ts: '1700000000.000100' })
    expect(JSON.parse(r.calls.fetch[0]?.body ?? '')).toEqual({
      channel: 'C0123ABCD',
      text: 'hello there',
      thread_ts: '1700000000.000100',
      parse: 'none',
    })
  })

  test('the connection is asked again before every send: a removed connection sends nothing', async () => {
    const r = await rigged()
    r.state.relay = 'gone'
    expect(await r.bots.send(CONN, POST)).toEqual({ kind: 'not_sent', say: REPLY_SENTENCES.removed })
    expect(r.calls.fetch.length).toBe(0)
  })

  test('text over 4,000 characters, or empty, is never sent', async () => {
    const r = await rigged()
    expect((await r.bots.send(CONN, { ...POST, text: 'x'.repeat(4001) })).kind).toBe('not_sent')
    expect((await r.bots.send(CONN, { ...POST, text: '  ' })).kind).toBe('not_sent')
    expect(r.calls.fetch.length).toBe(0)
  })

  test('a message for another workspace than the token is not sent', async () => {
    const r = await rigged()
    expect((await r.bots.send(CONN, { ...POST, team_id: 'T0OTHER99' })).kind).toBe('not_sent')
    expect(r.calls.fetch.length).toBe(0)
  })

  test('Slack says ratelimited (429, Retry-After 2): one retry after two seconds, then sent', async () => {
    const r = await rigged()
    r.state.posts.push(new Response('', { status: 429, headers: { 'retry-after': '2' } }), ok())
    const p = r.bots.send(CONN, POST)
    await waitTimers()
    expect(r.calls.fetch.length).toBe(1)
    r.clock.advance(1999)
    await waitTimers()
    expect(r.calls.fetch.length).toBe(1)
    r.clock.advance(1)
    expect(await p).toEqual({ kind: 'sent' })
    expect(r.calls.fetch.length).toBe(2)
  })

  test('a queued send whose own check says no (the owner turned the switch off) never posts', async () => {
    const r = await rigged()
    r.state.posts.push(new Response('', { status: 429, headers: { 'retry-after': '2' } }), ok())
    let wanted = true
    const first = r.bots.send(CONN, POST)
    await waitTimers()
    const second = r.bots.send(CONN, { ...POST, text: 'second' }, () => (wanted ? undefined : 'switched off'))
    await waitTimers()
    wanted = false
    r.clock.advance(2000)
    expect(await first).toEqual({ kind: 'sent' })
    expect(await second).toEqual({ kind: 'not_sent', say: 'switched off' })
    expect(r.calls.fetch.map((c) => c.body).filter((b) => b.includes('second'))).toEqual([])
    expect(r.calls.fetch.length).toBe(2) // the 429 and its one retry
  })

  test('a Retry-After over 30 seconds is not waited for: not sent, one fetch', async () => {
    const r = await rigged()
    r.state.posts.push(new Response('', { status: 429, headers: { 'retry-after': '31' } }))
    expect(await r.bots.send(CONN, POST)).toEqual({ kind: 'not_sent', say: REPLY_SENTENCES.busy })
    expect(r.calls.fetch.length).toBe(1)
  })

  test('limited again after the one retry: not sent, no third try', async () => {
    const r = await rigged()
    r.state.posts.push(
      ok({ ok: false, error: 'ratelimited' }, { headers: { 'retry-after': '1' } }),
      new Response('', { status: 429 }),
    )
    const p = r.bots.send(CONN, POST)
    await waitTimers()
    r.clock.advance(1000)
    expect(await p).toEqual({ kind: 'not_sent', say: REPLY_SENTENCES.busy })
    expect(r.calls.fetch.length).toBe(2)
  })

  test.each([
    ['a timeout', new DOMException('x', 'TimeoutError')],
    ['a network error', new Error('ECONNRESET')],
    ['a 502', new Response('', { status: 502 })],
    ['an answer that cannot be read', new Response('<html>', { status: 200 })],
    ['internal_error', ok({ ok: false, error: 'internal_error' })],
  ])('%s: "may not have been sent", and never a second try', async (_n, answer) => {
    const r = await rigged()
    r.state.posts.push(answer as Reply)
    expect(await r.bots.send(CONN, POST)).toEqual({ kind: 'maybe', say: REPLY_SENTENCES.maybe })
    expect(r.calls.fetch.length).toBe(1)
  })

  test.each([
    ['channel_not_found', REPLY_SENTENCES.cannotPost],
    ['not_in_channel', REPLY_SENTENCES.cannotPost],
    ['is_archived', REPLY_SENTENCES.cannotPost],
    ['msg_too_long', REPLY_SENTENCES.badText],
    ['no_text', REPLY_SENTENCES.badText],
    ['thread_not_found', REPLY_SENTENCES.threadGone],
    ['something_new', REPLY_SENTENCES.refused],
  ])('Slack error %s: one fixed sentence', async (code, say) => {
    const r = await rigged()
    r.state.posts.push(ok({ ok: false, error: code }))
    expect(await r.bots.send(CONN, POST)).toEqual({ kind: 'not_sent', say })
  })

  test.each(['invalid_auth', 'token_revoked', 'account_inactive'])(
    '%s: not sent, the status turns invalid, the owner is told, and no more sends are tried',
    async (code) => {
      const r = await rigged({ config: { [CONN]: { name: 'Support bot', status: 'set' } } })
      r.state.posts.push(ok({ ok: false, error: code }))
      expect(await r.bots.send(CONN, POST)).toEqual({ kind: 'not_sent', say: REPLY_SENTENCES.invalid })
      expect(r.config()?.[CONN]?.status).toBe('invalid')
      expect(r.notices.length).toBe(1)
      const again = await r.bots.send(CONN, POST)
      expect(again).toEqual({ kind: 'not_sent', say: REPLY_SENTENCES.invalid })
      expect(r.calls.fetch.length).toBe(1)
    },
  )

  test('a new token ends the invalid state', async () => {
    const r = await rigged({ config: { [CONN]: { name: 'Support bot', status: 'set' } } })
    r.state.posts.push(ok({ ok: false, error: 'token_revoked' }))
    await r.bots.send(CONN, POST)
    expect((await r.bots.send(CONN, POST)).kind).toBe('not_sent')
    expect(await r.bots.setToken(CONN, SENTINEL)).toStartWith('Saved: ')
    expect(await r.bots.send(CONN, POST)).toEqual({ kind: 'sent' })
  })
})

describe('the token never leaves the one header', () => {
  test('through success, every error, a timeout and a Slack answer that echoes the token', async () => {
    const r = await rigged({ config: { [CONN]: { name: 'Support bot', status: 'set' } } })
    const answers: unknown[] = []
    r.state.posts.push(
      ok(),
      ok({ ok: false, error: SENTINEL }),
      ok({ ok: false, error: 'channel_not_found', warning: SENTINEL }),
      new Error(`connect failed for ${SENTINEL}`),
      new Response(SENTINEL, { status: 500 }),
      ok({ ok: false, error: 'token_revoked' }),
    )
    for (let i = 0; i < 6; i++) answers.push(await r.bots.send(CONN, POST))
    answers.push(await r.bots.whoami(CONN))
    expect(everything(r, answers)).not.toContain('sentinelSECRET')
    expect(everything(r, answers)).not.toContain('xoxb-')
    for (const f of r.calls.fetch) expect(f.body).not.toContain('sentinelSECRET')
  })
})

describe('who the bot is', () => {
  test('names the bot and the workspace from auth.test, through the same gate', async () => {
    const r = await rigged()
    expect(await r.bots.whoami(CONN)).toEqual({
      ok: true,
      name: 'Support bot',
      thread: THREAD,
      bot: 'talos_bot',
      team: 'Acme',
    })
  })

  test('a refused gate or a refusing Slack answers one fixed sentence', async () => {
    const r = await rigged()
    r.state.relay = bot({ team_id: null })
    expect(await r.bots.whoami(CONN)).toEqual({ ok: false, say: REPLY_SENTENCES.notLearned })
    const q = await rigged()
    q.state.auth = { ok: false, error: 'invalid_auth' }
    expect((await q.bots.whoami(CONN)).ok).toBe(false)
  })
})
