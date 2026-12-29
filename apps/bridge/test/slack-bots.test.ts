// Slack bot tokens on the bridge (#1812, part 2a): entering a token, revoke and rotate; the token never leaves the one fetch that checks it.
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
    expect(await r.bots.setToken(CONN, `xox${'p'}-1234567890-notABotToken0001`)).toBe(SENTENCES.notABotToken)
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

  test('a locked keyring is a plain error, and the token is not kept anywhere else', async () => {
    const r = rig()
    r.store.fail = 'locked'
    expect(await r.bots.setToken(CONN, SENTINEL)).toBe(SENTENCES.keyringLocked)
    expect(r.store.items.size).toBe(0)
    expect(r.logs.join('\n') + JSON.stringify(r.config() ?? {}) + JSON.stringify(r.writes)).not.toContain(SENTINEL)
  })
})

describe('revoke and rotate', () => {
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
})

test('Slack errors cannot leak a token in answers, diagnostics or config', async () => {
  for (const failure of [new Error(SENTINEL), { ok: false, error: SENTINEL }]) {
    const r = rig()
    r.state.slack = failure
    const answer = await r.bots.setToken(CONN, SENTINEL)
    expect(JSON.stringify([answer, r.logs, r.config(), r.writes])).not.toContain('sentinelSECRET')
  }
})
