// #1812 part 2b: a thread's own session answers a Slack bot message through the main bridge, as the thread the hub proved. The record's
// thread and the connection's thread must both be its own: a worker on another thread's message or connection is refused.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CONFIG_PROPOSE_FEATURE,
  newUlid,
  type SecretStore,
  SLACK_BOT_READ_FEATURE,
  type SlackBotConnectionT,
} from '@talos-app/protocol'
import { t, waitFor } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { pgidOf } from '../src/hub/server.ts'
import { nullLogger } from '../src/log.ts'
import { replyKey } from '../src/slack-reply-records.ts'
import { type Harness, startHarness } from './helpers.ts'

setDefaultTimeout(t(120_000))

const NONCE = 'test-nonce-0123456789abcdef'
const CONN = 'cn_0123456789abcdefghijAB'
const SENTINEL = 'xox' + 'b-1234567890-sentinelSECRETvalue0001'
const TO = { channel: 'D0123ABCD', ts: '1700000000.000100', team_id: 'T0TEAM001', bot_user_id: 'U0BOT0001' }
const bot = (thread: string): SlackBotConnectionT => ({
  name: 'Support bot',
  thread,
  status: 'active',
  bot_user_id: 'U0BOT0001',
  bot_app_id: 'A0APP0001',
  team_id: 'T0TEAM001',
})

let x: Harness | undefined
let base = ''
const workers: Bridge[] = []
afterEach(async () => {
  for (const w of workers.splice(0)) await w.stop()
  await x?.stop()
  x = undefined
  if (base) rmSync(base, { recursive: true, force: true })
  base = ''
})
const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('')
let n = 0
const eid = () => `e_${'0'.repeat(16)}${String(++n + 500).padStart(10, '0')}`

async function start(connThread: string, auto = false) {
  base = mkdtempSync(join(realpathSync(tmpdir()), 'slack-w-'))
  const items = new Map<string, string>([
    [`talos-slack-bot\u0000${CONN}`, JSON.stringify({ token: SENTINEL, user_id: 'U0BOT0001', team_id: 'T0TEAM001' })],
  ])
  const store = {
    backend: 'file_0600',
    strength: 'file',
    get: async (s: string, a: string) => items.get(`${s}\u0000${a}`),
    set: async () => {},
    delete: async () => {},
    has: async (s: string, a: string) => items.has(`${s}\u0000${a}`),
  } as SecretStore
  const posts: unknown[] = []
  x = await startHarness({
    relay: { relayFeatures: [SLACK_BOT_READ_FEATURE, CONFIG_PROPOSE_FEATURE] },
    bridge: {
      slack: {
        store: async () => store,
        fetch: (async (url: string, init: RequestInit) => {
          if (url.endsWith('/auth.test'))
            return Response.json({
              ok: true,
              user_id: 'U0BOT0001',
              team_id: 'T0TEAM001',
              user: 'talos_bot',
              team: 'Acme',
            })
          posts.push(JSON.parse(String(init.body)))
          return Response.json({ ok: true })
        }) as never,
      },
    },
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      dedicated: { enabled: true },
      ...(auto ? { slack_auto_reply: { [CONN]: true } } : {}),
      threads: [
        ...c.threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
        },
      ],
    })) as never,
  })
  const h = x
  const http = h.bridge.ctx.http as unknown as Record<string, unknown>
  http.getSlackBot = async () => ({ kind: 'found', bot: bot(connThread) })
  http.listSlackBots = async () => []
  await h.bridge.ctx.slackBots?.idle()
  const at = new Date(Date.now() + 30 * 60_000).toISOString()
  writeFileSync(
    join(h.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: at, workers_supported: true },
      threads: {
        trip: {
          state: 'live',
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
          tmux: 't-trip',
          pane_pid: pgidOf(process.pid) as number,
          cwd: h.home,
          error: null,
        },
      },
    }),
  )
  mkdirSync(join(h.home, 'workers', 'trip'), { recursive: true })
  writeFileSync(join(h.home, 'workers', 'trip', 'nonce'), NONCE)
  const w = await Bridge.create({
    env: loadEnv({
      TALOS_APP_HOME: h.home,
      TALOS_APP_RELAY_URL: h.relay.httpUrl,
      TALOS_INBOX_ROOT: join(base, 'inbox'),
      TALOS_APP_WORKER_THREAD: 'trip',
      TALOS_APP_WORKER_NONCE: NONCE,
    }),
    logger: nullLogger,
    keyless: true,
  })
  workers.push(w)
  expect(await w.startWorker()).toBe(true)
  // every call the session makes to main and every answer it gets back, for the token check
  const hub: string[] = []
  const hubClient = w.hubClient as NonNullable<typeof w.hubClient>
  const rpc = hubClient.rpc.bind(hubClient)
  ;(hubClient as unknown as { rpc: unknown }).rpc = async (...a: unknown[]) => {
    hub.push(JSON.stringify(a))
    const r = await (rpc as (...b: unknown[]) => Promise<unknown>)(...a)
    hub.push(JSON.stringify(r))
    return r
  }
  return { h, w, posts, hub }
}

async function event(h: Harness, thread: string) {
  const id = eid()
  h.relay.sendToBridge({
    type: 'hook.event',
    id: newUlid(),
    delivery: 'live',
    event: {
      id,
      source: 'slack',
      connection: CONN,
      kind: 'slack.bot_dm',
      title: 'dm',
      summary: 'hi',
      actor: { name: 'Sam' },
      ts: new Date().toISOString(),
      thread,
      work: false,
      priority: 'normal',
      dedup_key: `slack:${id}`,
      reply_to: TO,
    },
  })
  await waitFor(() => h.bridge.ctx.store.kvGet(replyKey(id)) !== undefined, 8000, 'the record')
  return id
}

describe("a thread's own session", () => {
  test("answers its own thread's message: the card goes to its thread, made by the main bridge", async () => {
    const { h, w, posts } = await start('trip')
    const id = await event(h, 'trip')
    const r = await w.callTool('slack_reply', { thread_id: 'trip', event_id: id, text: 'on it' })
    expect(r.isError, text(r)).toBeFalsy()
    expect(text(r)).toMatch(/^card c_\w+ pending/)
    const card = h.relay.frames.find((f) => f.direction === 'from_bridge' && f.raw.type === 'card.create')?.raw
      .card as { thread_id: string; payload: unknown }
    expect(card.thread_id).toBe('trip')
    expect(card.payload).toMatchObject({ slack_send: { connection: CONN, channel: 'D0123ABCD', event_id: id } })
    expect(posts).toEqual([])
  })

  test("another thread's message is refused, and so is a thread_id that is not its own", async () => {
    const { h, w, posts } = await start('trip')
    const id = await event(h, 'general')
    const r = await w.callTool('slack_reply', { thread_id: 'trip', event_id: id, text: 'x' })
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('belongs to another thread')
    const r2 = await w.callTool('slack_reply', { thread_id: 'general', event_id: id, text: 'x' })
    expect(r2.isError).toBe(true)
    expect(text(r2)).toContain('can only post there')
    expect(h.relay.frames.some((f) => f.raw.type === 'card.create')).toBe(false)
    expect(posts).toEqual([])
  })

  test('a message recorded in its thread, on a connection that posts to another thread, is refused', async () => {
    const { h, w } = await start('general')
    const id = await event(h, 'trip')
    const r = await w.callTool('slack_reply', { thread_id: 'trip', event_id: id, text: 'x' })
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('belongs to another thread')
    expect(h.relay.frames.some((f) => f.raw.type === 'card.create')).toBe(false)
  })

  test("slack_whoami answers for a connection that posts to its thread, and refuses another thread's", async () => {
    const mine = await start('trip')
    const ok = await mine.w.callTool('slack_whoami', { connection: CONN })
    expect(text(ok)).toBe('Replies from "Support bot" go out as @talos_bot in Acme.')
    await mine.w.stop()
    workers.length = 0
    await x?.stop()
    x = undefined
    const other = await start('general')
    const no = await other.w.callTool('slack_whoami', { connection: CONN })
    expect(no.isError).toBe(true)
    expect(text(no)).toContain('belongs to another thread')
  })
})

describe("the token and a thread's own session", () => {
  test('with the switch on, a send from a worker leaves the token in no hub call, no answer and no relay frame', async () => {
    const { h, w, posts, hub } = await start('trip', true)
    const id = await event(h, 'trip')
    const out = [
      text(await w.callTool('slack_reply', { thread_id: 'trip', event_id: id, text: 'on it' })),
      text(await w.callTool('slack_whoami', { connection: CONN })),
    ]
    expect(out[0]).toBe('Sent to `D0123ABCD`.')
    expect(posts.length).toBe(1)
    expect(hub.length).toBeGreaterThanOrEqual(4)
    const dump = JSON.stringify([hub, out, h.relay.frames.map((f) => f.raw)])
    expect(dump).not.toContain('sentinelSECRET')
    expect(dump).not.toContain('xoxb-')
  })
})
