// Slack bot tokens on the bridge (#1812, part 2a): entering a token, the status key, revoke and rotate, and the rule that the token
// never leaves the Authorization header of the one fetch that checks it.
import { describe, expect, test } from 'bun:test'
import type { SecretStore, SlackBotConnectionT, SlackBotListItemT } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { RelayHttpError } from '../src/relay-http.ts'
import { SecretError } from '../src/secrets/store.ts'
import { SENTENCES, SLACK_BOT_SERVICE, SlackBots, type SlackReplyStatus } from '../src/slack-bots.ts'

const CONN = 'cn_0123456789abcdefghijAB'
const CONN2 = 'cn_ZYXWVUTSRQPONMLKJIhgfe'
const THREAD = 'th_0123456789abcdef012345'
const SENTINEL = 'xox' + 'b-1234567890-sentinelSECRETvalue0001'
const FEATURE = 'slack-bot-read/1'

const bot = (over: Partial<SlackBotConnectionT> = {}): SlackBotConnectionT => ({
  name: 'Support bot',
  thread: THREAD,
  status: 'active',
  bot_user_id: 'U0BOT0001',
  bot_app_id: 'A0APP0001',
  team_id: 'T0TEAM001',
  ...over,
})
const item = (conn_id: string, name = 'Support bot'): SlackBotListItemT => ({
  conn_id,
  name,
  thread: THREAD,
  status: 'active',
})

type Slack = { ok: boolean; error?: string; user_id?: string; team_id?: string; user?: string; team?: string }
const GOOD: Slack = { ok: true, user_id: 'U0BOT0001', team_id: 'T0TEAM001', user: 'talos_bot', team: 'Acme' }

function memoryStore(): SecretStore & { items: Map<string, string>; fail?: 'locked' } {
  const items = new Map<string, string>()
  const k = (s: string, a: string) => `${s}\u0000${a}`
  const s = {
    backend: 'file_0600' as const,
    strength: 'file' as const,
    items,
    fail: undefined as 'locked' | undefined,
    async get(service: string, account: string) {
      if (s.fail) throw new SecretError(s.fail, 'locked')
      return items.get(k(service, account))
    },
    async set(service: string, account: string, value: string) {
      if (s.fail) throw new SecretError(s.fail, 'locked')
      items.set(k(service, account), value)
    },
    async delete(service: string, account: string) {
      if (s.fail) throw new SecretError(s.fail, 'locked')
      items.delete(k(service, account))
    },
    async has(service: string, account: string) {
      if (s.fail) throw new SecretError(s.fail, 'locked')
      return items.has(k(service, account))
    },
  }
  return s
}

function rig(
  o: {
    features?: string[]
    ready?: boolean
    active?: () => boolean
    config?: Record<string, { name: string; status: SlackReplyStatus }>
  } = {},
) {
  const clock = fakeClock('2031-03-05T10:00:00.000Z')
  const store = memoryStore()
  const logs: string[] = []
  const calls = { list: 0, get: [] as string[], fetch: [] as Array<{ url: string; auth: string | null }> }
  const state = {
    list: [item(CONN)] as SlackBotListItemT[] | Error,
    bots: new Map<string, SlackBotConnectionT | 'gone' | Error>([[CONN, bot()]]),
    slack: GOOD as Slack | Error | { status: number },
  }
  let config: Record<string, { name: string; status: SlackReplyStatus }> | undefined = o.config
  const writes: unknown[] = []
  const notices: Array<{ text: string; thread: string }> = []
  const sentinelsSeen: string[] = []
  const bots = new SlackBots({
    http: {
      async listSlackBots() {
        calls.list++
        if (state.list instanceof Error) throw state.list
        return state.list
      },
      async getSlackBot(id: string) {
        calls.get.push(id)
        const b = state.bots.get(id)
        if (b instanceof Error) throw b
        if (b === undefined || b === 'gone') return { kind: 'gone' as const }
        return { kind: 'found' as const, bot: b }
      },
    },
    store: async () => store,
    fetch: (async (url: string, init: RequestInit) => {
      const auth = new Headers(init.headers).get('authorization')
      calls.fetch.push({ url, auth })
      if (state.slack instanceof Error) throw state.slack
      if ('status' in state.slack) return new Response('', { status: state.slack.status })
      return Response.json(state.slack)
    }) as never,
    clock,
    ...(o.active ? { active: o.active } : {}),
    notice: (text, thread) => void notices.push({ text, thread }),
    log: {
      warn: (m, f) => logs.push(JSON.stringify({ m, f })),
      info: (m, f) => logs.push(JSON.stringify({ m, f })),
    },
    status: {
      read: () => config,
      write: (next) => {
        config = next
        writes.push(structuredClone(next))
      },
    },
  })
  if (o.ready !== false) bots.onReady(o.features ?? [FEATURE])
  return { bots, clock, store, logs, calls, state, writes, notices, sentinelsSeen, config: () => config }
}

const stored = (r: ReturnType<typeof rig>, conn = CONN) => {
  const v = r.store.items.get(`${SLACK_BOT_SERVICE}\u0000${conn}`)
  return v === undefined ? undefined : (JSON.parse(v) as Record<string, string>)
}
const put = (r: ReturnType<typeof rig>, conn = CONN, over: Record<string, string> = {}) =>
  r.store.items.set(
    `${SLACK_BOT_SERVICE}\u0000${conn}`,
    JSON.stringify({ token: SENTINEL, user_id: 'U0BOT0001', team_id: 'T0TEAM001', ...over }),
  )

describe('entering a token', () => {
  test('a relay without slack-bot-read/1: "Update your relay first." and no call at all', async () => {
    const r = rig({ features: ['other/1'] })
    expect(await r.bots.setToken(CONN, SENTINEL)).toBe('Update your relay first.')
    expect(r.calls.get).toEqual([])
    expect(r.calls.fetch).toEqual([])
    expect(r.store.items.size).toBe(0)
  })

  test('before any ready, the features are unknown: refused the same way', async () => {
    const r = rig({ ready: false })
    expect(await r.bots.setToken(CONN, SENTINEL)).toBe('Update your relay first.')
  })

  test('every learned id must be there: DM the bot once', async () => {
    for (const k of ['bot_user_id', 'bot_app_id', 'team_id'] as const) {
      const r = rig()
      r.state.bots.set(CONN, bot({ [k]: null }))
      expect(await r.bots.setToken(CONN, SENTINEL)).toBe('DM the bot once, then run this again.')
      expect(r.calls.fetch).toEqual([]) // the token is not even sent to Slack
      expect(r.store.items.size).toBe(0)
    }
  })

  test('the connection is gone: a fixed sentence, nothing stored', async () => {
    const r = rig()
    r.state.bots.set(CONN, 'gone')
    expect(await r.bots.setToken(CONN, SENTINEL)).toBe(SENTENCES.noSuchConnection)
    expect(r.store.items.size).toBe(0)
  })

  test('the relay cannot be asked (an error, a plain 404): not "gone", and the same sentence', async () => {
    const r = rig()
    r.state.bots.set(CONN, new RelayHttpError(404, 'slack bot read -> 404'))
    expect(await r.bots.setToken(CONN, SENTINEL)).toBe(SENTENCES.relayDown)
    r.state.bots.set(CONN, new RelayHttpError(503, 'x'))
    expect(await r.bots.setToken(CONN, SENTINEL)).toBe(SENTENCES.relayDown)
    expect(r.store.items.size).toBe(0)
  })

  test('a mismatched user_id or team_id is refused and nothing is stored', async () => {
    for (const bad of [{ user_id: 'U0OTHER01' }, { team_id: 'T0OTHER01' }]) {
      const r = rig()
      r.state.slack = { ...GOOD, ...bad }
      expect(await r.bots.setToken(CONN, SENTINEL)).toBe(SENTENCES.wrongBot)
      expect(r.store.items.size).toBe(0)
    }
  })

  test('a token that is not a bot token is refused before anything is called', async () => {
    const r = rig()
    expect(await r.bots.setToken(CONN, 'xox' + 'p-1234567890-userTokenNotBot')).toBe(SENTENCES.notABotToken)
    expect(await r.bots.setToken(CONN, 'hello')).toBe(SENTENCES.notABotToken)
    expect(r.calls.fetch).toEqual([])
    expect(r.calls.get).toEqual([])
  })

  test('success: auth.test is called with the token in the Authorization header, the token and identity are stored, one fixed sentence', async () => {
    const r = rig()
    const say = await r.bots.setToken(CONN, SENTINEL)
    expect(say).toBe('Saved: replies go out as @talos_bot in Acme.')
    expect(r.calls.fetch).toEqual([{ url: 'https://slack.com/api/auth.test', auth: `Bearer ${SENTINEL}` }])
    expect(stored(r)).toEqual({ token: SENTINEL, user_id: 'U0BOT0001', team_id: 'T0TEAM001' })
    expect(r.config()).toEqual({ [CONN]: { name: 'Support bot', status: 'set' } })
  })

  test('each Slack error code gives its fixed sentence and stores nothing', async () => {
    const cases: Array<[string, string]> = [
      ['invalid_auth', SENTENCES.slackRefused],
      ['token_revoked', SENTENCES.slackRefused],
      ['account_inactive', SENTENCES.slackRefused],
      ['not_authed', SENTENCES.slackRefused],
      ['ratelimited', SENTENCES.slackBusy],
      ['something_new', SENTENCES.slackOther],
      [SENTINEL, SENTENCES.slackOther], // a code that is the token itself is never echoed
    ]
    for (const [error, sentence] of cases) {
      const r = rig()
      r.state.slack = { ok: false, error }
      expect(await r.bots.setToken(CONN, SENTINEL)).toBe(sentence)
      expect(r.store.items.size).toBe(0)
    }
  })

  test('a network error, an HTTP error and a bad body each give a fixed sentence', async () => {
    const r = rig()
    r.state.slack = new Error(`connect failed for Bearer ${SENTINEL}`)
    expect(await r.bots.setToken(CONN, SENTINEL)).toBe(SENTENCES.slackUnreachable)
    r.state.slack = { status: 500 }
    expect(await r.bots.setToken(CONN, SENTINEL)).toBe(SENTENCES.slackUnreachable)
    r.state.slack = { status: 429 }
    expect(await r.bots.setToken(CONN, SENTINEL)).toBe(SENTENCES.slackBusy)
    expect(r.store.items.size).toBe(0)
  })

  test('a locked keyring is a plain error, and the token is not kept anywhere else', async () => {
    const r = rig()
    r.store.fail = 'locked'
    expect(await r.bots.setToken(CONN, SENTINEL)).toBe(SENTENCES.keyringLocked)
    expect(r.store.items.size).toBe(0)
  })

  test('--remove deletes the token and the status goes to none; a locked keyring is a plain error', async () => {
    const r = rig()
    await r.bots.setToken(CONN, SENTINEL)
    r.store.fail = 'locked'
    expect(await r.bots.removeToken(CONN)).toBe(SENTENCES.keyringLocked)
    r.store.fail = undefined
    expect(await r.bots.removeToken(CONN)).toBe(SENTENCES.removed)
    expect(stored(r)).toBeUndefined()
    expect(r.config()?.[CONN]?.status).toBe('none')
    expect(await r.bots.removeToken(CONN)).toBe(SENTENCES.nothingToRemove)
  })

  test('a new token replaces an invalid one and the status is set again', async () => {
    const r = rig({ ready: false })
    put(r)
    r.state.slack = { ok: false, error: 'token_revoked' }
    r.bots.onReady([FEATURE])
    await r.bots.idle()
    expect(r.config()?.[CONN]?.status).toBe('invalid')
    r.state.slack = GOOD
    await r.bots.setToken(CONN, SENTINEL)
    expect(r.config()?.[CONN]?.status).toBe('set')
  })
})

describe('a token op is never cut short', () => {
  test('a slow store.set holds the queue: a remove behind it runs AFTER the set, removes the token, and the status ends as none', async () => {
    const r = rig()
    let release: (() => void) | undefined
    const gate = new Promise<void>((res) => {
      release = res
    })
    const realSet = r.store.set.bind(r.store)
    r.store.set = async (s, a, v) => {
      await gate
      await realSet(s, a, v)
    }
    const order: string[] = []
    const set = r.bots.setToken(CONN, SENTINEL).then((x) => (order.push('set'), x))
    await new Promise((res) => setTimeout(res, 5)) // the set is inside store.set
    const remove = r.bots.removeToken(CONN).then((x) => (order.push('remove'), x))
    r.clock.advance(120_000) // however long it takes on the clock, nothing answers early or runs beside it
    await new Promise((res) => setTimeout(res, 5))
    expect(order).toEqual([])
    release?.()
    expect(await set).toMatch(/^Saved:/)
    expect(await remove).toBe(SENTENCES.removed)
    expect(order).toEqual(['set', 'remove'])
    expect(stored(r)).toBeUndefined()
    expect(r.config()?.[CONN]?.status).toBe('none')
  })
})

describe('the status key (slack_reply)', () => {
  test('a relay that does not list the feature: nothing is written', async () => {
    const r = rig({ features: [] })
    await r.bots.idle()
    expect(r.writes).toEqual([])
    expect(r.calls.list).toBe(0)
  })

  test('supported and no bot connection: the empty object is written', async () => {
    const r = rig()
    r.state.list = []
    r.bots.onReady([FEATURE])
    await r.bots.idle()
    expect(r.config()).toEqual({})
  })

  test('supported, connections without tokens: none; with a token: set; names come from the list', async () => {
    const r = rig({ ready: false })
    r.state.list = [item(CONN, 'Support bot'), item(CONN2, 'Sales bot')]
    r.state.bots.set(CONN2, bot({ name: 'Sales bot' }))
    put(r, CONN)
    r.bots.onReady([FEATURE])
    await r.bots.idle()
    expect(r.config()).toEqual({
      [CONN]: { name: 'Support bot', status: 'set' },
      [CONN2]: { name: 'Sales bot', status: 'none' },
    })
  })

  test('the list is read at start and every 10 minutes (a fake clock), not before', async () => {
    const r = rig()
    await r.bots.idle()
    expect(r.calls.list).toBe(1)
    r.clock.advance(599_999)
    await r.bots.idle()
    expect(r.calls.list).toBe(1)
    r.state.list = [item(CONN), item(CONN2, 'Sales bot')]
    r.clock.advance(1)
    await r.bots.idle()
    expect(r.calls.list).toBe(2)
    expect(Object.keys(r.config() ?? {}).sort()).toEqual([CONN, CONN2].sort())
    r.clock.set(r.clock.now() + 3 * 3_600_000) // a long jump (sleep): one more read, not eighteen
    r.clock.advance(0)
    await r.bots.idle()
    expect(r.calls.list).toBe(3)
  })

  test('a list that cannot be read keeps the status as it was, and the next tick tries again', async () => {
    const r = rig()
    await r.bots.idle()
    const before = structuredClone(r.config())
    r.state.list = new RelayHttpError(500, 'x')
    r.clock.advance(600_000)
    await r.bots.idle()
    expect(r.config()).toEqual(before)
    r.state.list = [item(CONN2, 'Sales bot')]
    r.state.bots.set(CONN2, bot())
    r.clock.advance(600_000)
    await r.bots.idle()
    expect(Object.keys(r.config() ?? {})).toEqual([CONN2])
  })

  test('the config is rewritten only when it changed', async () => {
    const r = rig()
    await r.bots.idle()
    const n = r.writes.length
    r.clock.advance(600_000)
    await r.bots.idle()
    expect(r.writes.length).toBe(n)
  })

  test('a superseded or closing bridge neither reads the list nor writes the config', async () => {
    let active = false
    const r = rig({ ready: false, active: () => active })
    r.bots.onReady([FEATURE])
    await r.bots.idle()
    expect(r.calls.list).toBe(0)
    expect(r.writes).toEqual([])
    active = true
    r.clock.advance(600_000)
    await r.bots.idle()
    expect(r.calls.list).toBe(1)
    expect(r.config()).toEqual({ [CONN]: { name: 'Support bot', status: 'none' } })
  })

  test('stop() ends the timer', async () => {
    const r = rig()
    await r.bots.idle()
    r.bots.stop()
    r.clock.advance(1_200_000)
    await r.bots.idle()
    expect(r.calls.list).toBe(1)
    expect(r.clock.pending).toBe(0)
  })
})

describe('revoke and rotate', () => {
  test('at start, a stored token whose connection is gone is deleted (only for the exact 404)', async () => {
    const r = rig({ ready: false })
    put(r)
    r.state.bots.set(CONN, 'gone')
    r.bots.onReady([FEATURE])
    await r.bots.idle()
    expect(stored(r)).toBeUndefined()
    expect(r.config()?.[CONN]).toBeUndefined()
  })

  test('at start, a relay that errors (a plain 404 included) leaves the token alone', async () => {
    const r = rig({ ready: false })
    put(r)
    r.state.bots.set(CONN, new RelayHttpError(404, 'plain'))
    r.bots.onReady([FEATURE])
    await r.bots.idle()
    expect(stored(r)).toBeDefined()
    expect(r.config()?.[CONN]?.status).toBe('set')
  })

  test('on a list refresh, a connection that dropped out of the list and answers "gone" loses its token', async () => {
    const r = rig({ ready: false })
    r.state.list = [item(CONN), item(CONN2, 'Sales bot')]
    r.state.bots.set(CONN2, bot())
    put(r, CONN)
    put(r, CONN2)
    r.bots.onReady([FEATURE])
    await r.bots.idle()
    r.state.list = [item(CONN2, 'Sales bot')]
    r.state.bots.set(CONN, 'gone')
    r.clock.advance(600_000)
    await r.bots.idle()
    expect(stored(r, CONN)).toBeUndefined()
    expect(stored(r, CONN2)).toBeDefined()
    expect(Object.keys(r.config() ?? {})).toEqual([CONN2])
  })

  test('a connection that dropped out of the list but cannot be confirmed gone keeps its token', async () => {
    const r = rig({ ready: false })
    put(r)
    r.bots.onReady([FEATURE])
    await r.bots.idle()
    r.state.list = []
    r.state.bots.set(CONN, new RelayHttpError(500, 'x'))
    r.clock.advance(600_000)
    await r.bots.idle()
    expect(stored(r)).toBeDefined()
  })

  test('at start, invalid_auth, token_revoked and account_inactive give invalid', async () => {
    for (const error of ['invalid_auth', 'token_revoked', 'account_inactive']) {
      const r = rig({ ready: false })
      put(r)
      r.state.slack = { ok: false, error }
      r.bots.onReady([FEATURE])
      await r.bots.idle()
      expect(r.config()?.[CONN]?.status).toBe('invalid')
      expect(stored(r)).toBeDefined() // kept: the owner replaces it with a new one
    }
  })

  test('at start, a rate limit or a network error does not mark a good token invalid', async () => {
    for (const slack of [{ ok: false, error: 'ratelimited' }, new Error('down'), { status: 503 }]) {
      const r = rig({ ready: false })
      put(r)
      r.state.slack = slack
      r.bots.onReady([FEATURE])
      await r.bots.idle()
      expect(r.config()?.[CONN]?.status).toBe('set')
    }
  })

  test('at start, an identity that no longer matches the stored one gives invalid', async () => {
    for (const bad of [{ user_id: 'U0OTHER01' }, { team_id: 'T0OTHER01' }]) {
      const r = rig({ ready: false })
      put(r)
      r.state.slack = { ...GOOD, ...bad }
      r.bots.onReady([FEATURE])
      await r.bots.idle()
      expect(r.config()?.[CONN]?.status).toBe('invalid')
    }
  })

  test('a relay that learned a different bot gives invalid', async () => {
    const r = rig({ ready: false })
    put(r)
    r.state.bots.set(CONN, bot({ bot_user_id: 'U0NEWBOT1' }))
    r.bots.onReady([FEATURE])
    await r.bots.idle()
    expect(r.config()?.[CONN]?.status).toBe('invalid')
  })

  test('an inconclusive start check keeps the previous status instead of showing "set"', async () => {
    for (const slack of [
      { ok: false, error: 'ratelimited' },
      new Error('down'),
      { status: 503 },
      { ok: false, error: 'fatal_error' },
    ]) {
      const r = rig({ ready: false, config: { [CONN]: { name: 'Support bot', status: 'invalid' } } })
      put(r)
      r.state.slack = slack
      r.bots.onReady([FEATURE])
      await r.bots.idle()
      expect(r.config()?.[CONN]?.status).toBe('invalid')
    }
  })

  test('the start check is still owed after an inconclusive one: the next tick retries until it is conclusive', async () => {
    const r = rig({ ready: false })
    put(r)
    r.state.slack = new Error('down')
    r.bots.onReady([FEATURE])
    await r.bots.idle()
    expect(r.calls.fetch.length).toBe(1)
    expect(r.config()?.[CONN]?.status).toBe('set') // nothing known against it yet
    r.state.slack = { ok: false, error: 'token_revoked' }
    r.clock.advance(600_000)
    await r.bots.idle()
    expect(r.calls.fetch.length).toBe(2)
    expect(r.config()?.[CONN]?.status).toBe('invalid')
    r.clock.advance(600_000) // conclusive now: not asked again
    await r.bots.idle()
    expect(r.calls.fetch.length).toBe(2)
  })

  test('a failed first list read does not lose the start check: it runs on the first tick that can read the list', async () => {
    const r = rig({ ready: false })
    put(r)
    r.state.list = new RelayHttpError(500, 'x')
    r.state.slack = { ok: false, error: 'invalid_auth' }
    r.bots.onReady([FEATURE])
    await r.bots.idle()
    expect(r.calls.fetch.length).toBe(0)
    r.state.list = [item(CONN)]
    r.clock.advance(600_000)
    await r.bots.idle()
    expect(r.calls.fetch.length).toBe(1)
    expect(r.config()?.[CONN]?.status).toBe('invalid')
  })

  test('auth.test is called at start only, not on each list refresh', async () => {
    const r = rig({ ready: false })
    put(r)
    r.bots.onReady([FEATURE])
    await r.bots.idle()
    expect(r.calls.fetch.length).toBe(1)
    r.clock.advance(600_000)
    await r.bots.idle()
    expect(r.calls.fetch.length).toBe(1)
  })
})

describe('the owner is told once when a token turns invalid', () => {
  const revoke = async (r: ReturnType<typeof rig>) => {
    put(r)
    r.state.slack = { ok: false, error: 'token_revoked' }
    r.bots.onReady([FEATURE])
    await r.bots.idle()
  }

  test("one line in the connection's thread, with the command off a Mac, and not again on later refreshes", async () => {
    const r = rig({ ready: false })
    await revoke(r)
    expect(r.notices).toEqual([
      {
        thread: THREAD,
        text: `The Slack token for "Support bot" stopped working, so your agent cannot reply as that bot. Run: talos-app slack bot-token ${CONN}`,
      },
    ])
    r.clock.advance(600_000)
    await r.bots.idle()
    r.clock.advance(600_000)
    await r.bots.idle()
    expect(r.notices.length).toBe(1)
  })

  test('the same wording on every platform: no pointer at the Mac window until that field ships', async () => {
    const r = rig({ ready: false })
    await revoke(r)
    expect(r.notices[0]?.text).not.toMatch(/Settings|Mac/)
    expect(r.notices[0]?.text).toContain(`Run: talos-app slack bot-token ${CONN}`)
  })

  test('not told again after a restart when the config already said invalid; told again after it was good in between', async () => {
    const was = rig({ ready: false, config: { [CONN]: { name: 'Support bot', status: 'invalid' } } })
    await revoke(was)
    expect(was.notices).toEqual([])
    const r = rig({ ready: false })
    await revoke(r)
    r.state.slack = GOOD
    await r.bots.setToken(CONN, SENTINEL) // a new token: good again
    r.state.slack = { ok: false, error: 'token_revoked' }
    r.store.items.clear()
    put(r)
    r.bots.onReady([])
    r.bots.onReady([FEATURE]) // a new start check
    await r.bots.idle()
    expect(r.notices.length).toBe(2)
  })

  test('an identity mismatch gives the same one line; the token and the name never leak into it', async () => {
    const r = rig({ ready: false })
    put(r)
    r.state.bots.set(CONN, bot({ bot_user_id: 'U0NEWBOT1', name: `Bot ${SENTINEL}` }))
    r.state.list = [item(CONN, `Bot ${SENTINEL}`)]
    r.bots.onReady([FEATURE])
    await r.bots.idle()
    expect(r.notices.length).toBe(1)
    expect(r.notices[0]?.text).not.toContain('sentinelSECRET')
  })
})

describe('the token reaches nothing but the Authorization header', () => {
  test('success, every error, a network error, a locked keyring and the start re-check: the sentinel is in no answer, log or config', async () => {
    const seen: string[] = []
    const scenes: Array<(r: ReturnType<typeof rig>) => Promise<unknown>> = [
      (r) => r.bots.setToken(CONN, SENTINEL),
      async (r) => {
        r.state.slack = { ok: false, error: 'invalid_auth' }
        return r.bots.setToken(CONN, SENTINEL)
      },
      async (r) => {
        r.state.slack = { ok: false, error: SENTINEL }
        return r.bots.setToken(CONN, SENTINEL)
      },
      async (r) => {
        r.state.slack = new Error(`failed ${SENTINEL}`)
        return r.bots.setToken(CONN, SENTINEL)
      },
      async (r) => {
        r.state.slack = { ...GOOD, user: `bot ${SENTINEL}`, team: SENTINEL }
        return r.bots.setToken(CONN, SENTINEL)
      },
      async (r) => {
        r.store.fail = 'locked'
        return r.bots.setToken(CONN, SENTINEL)
      },
      async (r) => {
        put(r)
        r.state.slack = new Error(`failed ${SENTINEL}`)
        r.bots.onReady([])
        r.bots.onReady([FEATURE]) // a relay that stopped listing it and listed it again: a new start
        await r.bots.idle()
        r.state.slack = { ok: false, error: 'token_revoked' }
        r.bots.onReady([])
        r.bots.onReady([FEATURE])
        await r.bots.idle()
        return r.bots.removeToken(CONN)
      },
    ]
    for (const scene of scenes) {
      const r = rig()
      const out = await scene(r).catch((e) => `THROWN ${(e as Error).message}`)
      seen.push(String(out), ...r.logs, JSON.stringify(r.config() ?? null), JSON.stringify(r.writes))
      // the one place it may be: the fake fetch's Authorization header
      for (const c of r.calls.fetch) expect(c.auth === null || c.auth === `Bearer ${SENTINEL}`).toBe(true)
    }
    for (const s of seen) expect(s).not.toContain('sentinelSECRET')
    expect(seen.length).toBeGreaterThan(10) // the scenes did run
  })
})
