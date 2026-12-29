// #1812 part 2b: the checks before a reply and the one chat.postMessage fetch. The token is read inside the send, into the
// Authorization header only: it is in no answer, log line, notice or config write.
import { describe, expect, test } from 'bun:test'
import type { SecretStore, SlackBotConnectionT } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { SlackBots, type SlackReplyStatus } from '../src/slack-bots.ts'
import { REPLY_SENTENCES } from '../src/slack-send.ts'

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
  await new Promise<void>((resolve) => setImmediate(resolve))
}

describe('the checks before a reply', () => {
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
})

describe('sending', () => {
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

  test.each([['a timeout', new DOMException('x', 'TimeoutError')]])(
    '%s: "may not have been sent", and never a second try',
    async (_n, answer) => {
      const r = await rigged()
      r.state.posts.push(answer as Reply)
      expect(await r.bots.send(CONN, POST)).toEqual({ kind: 'maybe', say: REPLY_SENTENCES.maybe })
      expect(r.calls.fetch.length).toBe(1)
    },
  )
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
