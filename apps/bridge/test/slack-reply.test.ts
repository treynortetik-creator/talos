// #1812 part 2b, on a live bridge: a Slack bot event is kept as a reply record BEFORE the agent hears of it; `slack_reply` answers it
// with a card (the owner's tap sends, the bridge sends the approved text) or, with the owner's switch on, at once; every refusal still
// holds with the switch on; and the token is in none of the tool results, cards, notes, log lines or relay frames.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  bindingFrom,
  type CardT,
  CONFIG_PROPOSE_FEATURE,
  editedHash,
  newId,
  newUlid,
  type ReplyToT,
  type SecretStore,
  SLACK_BOT_READ_FEATURE,
  type SlackBotConnectionT,
} from '@talos-app/protocol'
import { t, waitFor } from '@talos-app/testkit'
import { RPC_TIMEOUT_BY_TOOL } from '../src/hub/client.ts'
import { createLogger } from '../src/log.ts'
import { SENDING_PREFIX, SlackReply } from '../src/slack-reply.ts'
import { replyKey } from '../src/slack-reply-records.ts'
import { REPLY_SENTENCES } from '../src/slack-send.ts'
import { type Harness, pushCardResolvePastRelay, startHarness, systemNotices } from './helpers.ts'

setDefaultTimeout(t(120_000))

const CONN = 'cn_0123456789abcdefghijAB'
const SENTINEL = 'xox' + 'b-1234567890-sentinelSECRETvalue0001'
const SERVICE = 'talos-slack-bot'
const TO: ReplyToT = { channel: 'D0123ABCD', ts: '1700000000.000100', team_id: 'T0TEAM001', bot_user_id: 'U0BOT0001' }
const MENTION_TO: ReplyToT = { ...TO, channel: 'C0123ABCD', thread_ts: '1700000000.000100' }
const bot = (over: Partial<SlackBotConnectionT> = {}): SlackBotConnectionT => ({
  name: 'Support bot',
  thread: 'general',
  status: 'active',
  bot_user_id: 'U0BOT0001',
  bot_app_id: 'A0APP0001',
  team_id: 'T0TEAM001',
  ...over,
})

type Post = { url: string; auth: string | null; body: Record<string, unknown> }
let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

async function start(o: { auto?: boolean; always?: boolean; events?: boolean } = {}) {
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
  const posts: Post[] = []
  const slack = {
    answers: [] as Array<Response | Error>,
    /** While set, a post waits here after it is recorded (a send held in flight). */
    hold: undefined as Promise<void> | undefined,
    relay: bot() as SlackBotConnectionT | 'gone',
    auth: { ok: true, user_id: 'U0BOT0001', team_id: 'T0TEAM001', user: 'talos_bot', team: 'Acme' },
  }
  const logs: string[] = []
  const x = await startHarness({
    relay: { relayFeatures: [SLACK_BOT_READ_FEATURE, CONFIG_PROPOSE_FEATURE] },
    bridge: {
      logger: createLogger(null, 'debug', (l) => logs.push(l)),
      slack: {
        store: async () => store,
        fetch: (async (url: string, init: RequestInit) => {
          if (url.endsWith('/auth.test')) return Response.json(slack.auth)
          posts.push({
            url,
            auth: new Headers(init.headers).get('authorization'),
            body: JSON.parse(String(init.body)) as Record<string, unknown>,
          })
          if (slack.hold) await slack.hold
          const next = slack.answers.shift() ?? Response.json({ ok: true })
          if (next instanceof Error) throw next
          return next
        }) as never,
      },
    },
    config: ((c: Record<string, unknown>) => ({
      ...c,
      ...(o.auto ? { slack_auto_reply: { [CONN]: true } } : {}),
      ...(o.always ? { always_allow: [{ kind: 'message', destination: null }] } : {}),
    })) as never,
  })
  h = x
  const http = x.bridge.ctx.http as unknown as Record<string, unknown>
  http.getSlackBot = async () => (slack.relay === 'gone' ? { kind: 'gone' } : { kind: 'found', bot: slack.relay })
  http.listSlackBots = async () => []
  await x.bridge.ctx.slackBots?.idle()
  posts.length = 0
  return { x, items, posts, slack, logs }
}

let n = 0
const eid = () => `e_${'0'.repeat(16)}${String(++n).padStart(10, '0')}`

/** A Slack bot event as the relay sends it, and the wait until the agent has been told. */
async function deliver(
  x: Harness,
  o: { id?: string; kind?: string; reply_to?: ReplyToT | undefined; thread?: string; connection?: string } = {},
) {
  const id = o.id ?? eid()
  const before = x.notes.length
  x.relay.sendToBridge({
    type: 'hook.event',
    id: newUlid(),
    delivery: 'live',
    event: {
      id,
      source: 'slack',
      connection: o.connection ?? CONN,
      kind: o.kind ?? 'slack.bot_dm',
      title: 'Direct message to the bot',
      summary: 'Is the build green?',
      actor: { name: 'Sam' },
      ts: new Date().toISOString(),
      thread: o.thread ?? 'general',
      work: false,
      priority: 'normal',
      dedup_key: `slack:${id}`,
      ...('reply_to' in o ? (o.reply_to ? { reply_to: o.reply_to } : {}) : { reply_to: TO }),
    },
  })
  await waitFor(() => x.notes.length > before, 8000, 'the event note')
  return id
}

const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('')
const reply = (x: Harness, event_id: string, body = 'Yes, it is green.', thread_id = 'general') =>
  x.bridge.callTool('slack_reply', { thread_id, event_id, text: body })
const cards = (x: Harness) =>
  x.relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.raw.type === 'card.create')
    .map((f) => f.raw.card as CardT)
const cardId = (r: { content: Array<{ type: string; text?: string }> }) =>
  /card (c_\w+) pending/.exec(text(r))?.[1] as string

/** The owner's tap on the card, past the relay's checks, optionally with edited text. */
async function tap(x: Harness, card: CardT, action: 'primary' | 'kill' | 'revise' = 'primary', edit?: string) {
  const extra = edit
    ? { edited: { fields: [], body: edit }, edited_hash: editedHash(bindingFrom(card), { fields: [], body: edit }) }
    : {}
  const frame = await pushCardResolvePastRelay(x, card, card.payload_hash, action, extra)
  return frame
}
const updated = (x: Harness, id: string, state: string) =>
  x.relay.expectFrame('card.update', (f) => f.card_id === id && f.state === state, { direction: 'from_bridge' })

/** Everything the agent, the owner, the relay and the log could have seen. */
const everything = (x: Harness, logs: string[], ...more: unknown[]) =>
  JSON.stringify([x.notes, x.relay.frames.map((f) => f.raw), logs, more, systemNotices(x)])

describe('the record', () => {
  test('is written before the agent is told, under the thread the event resolved to', async () => {
    const { x } = await start()
    const id = eid()
    let had: string | undefined
    x.bridge.setEmit(async () => {
      had = x.bridge.ctx.store.kvGet(replyKey(id))
    })
    x.relay.sendToBridge({
      type: 'hook.event',
      id: newUlid(),
      delivery: 'live',
      event: {
        id,
        source: 'slack',
        connection: CONN,
        kind: 'slack.bot_mention',
        title: 'mention',
        summary: 'hi',
        actor: { name: 'Sam' },
        ts: new Date().toISOString(),
        thread: 'no_such_thread', // the relay named a thread this bridge does not have
        work: false,
        priority: 'normal',
        dedup_key: `slack:${id}`,
        reply_to: MENTION_TO,
      },
    })
    await waitFor(() => had !== undefined, 8000, 'the emit')
    const rec = JSON.parse(had as string)
    expect(rec).toMatchObject({ connection: CONN, kind: 'slack.bot_mention', reply_to: MENTION_TO })
    expect(rec.thread).toBe(x.bridge.ctx.config.config.default_thread)
  })

  test('an event with no reply_to (an old relay) leaves nothing to answer', async () => {
    const { x } = await start()
    const id = await deliver(x, { reply_to: undefined })
    expect(x.bridge.ctx.store.kvGet(replyKey(id))).toBeUndefined()
    const r = await reply(x, id)
    expect(r.isError).toBe(true)
  })
})

describe('slack_reply with the switch off', () => {
  test('makes a high-risk message card that carries slack_send, sends nothing yet, and says so', async () => {
    const { x, posts } = await start()
    const id = await deliver(x)
    const r = await reply(x, id)
    expect(r.isError, text(r)).toBeFalsy()
    expect(text(r)).toMatch(/^card c_\w+ pending, expires \d{4}-/)
    const [card] = cards(x)
    expect(card).toBeDefined()
    expect(card).toMatchObject({
      kind: 'message',
      risk: 'high',
      body: 'Yes, it is green.',
      allow_edit: true,
      thread_id: 'general',
      payload: { v: 1, slack_send: { connection: CONN, channel: 'D0123ABCD', event_id: id } },
    })
    expect(JSON.stringify(card?.destination)).toContain('Send as the bot of Support bot to DM `D0123ABCD`')
    expect(card?.warning).toContain("Turn on 'Let my agent reply in Slack without asking'")
    expect(posts).toEqual([])
  })

  test('a threaded mention is shown as a thread and sent with thread_ts', async () => {
    const { x, posts } = await start()
    const id = await deliver(x, { kind: 'slack.bot_mention', reply_to: MENTION_TO })
    const r = await reply(x, id)
    const [card] = cards(x)
    expect(JSON.stringify(card?.destination)).toContain('thread `1700000000.000100` in channel `C0123ABCD`')
    await tap(x, card as CardT)
    await waitFor(() => posts.length === 1, 8000, 'the post')
    expect(posts[0]?.body).toEqual({
      channel: 'C0123ABCD',
      text: 'Yes, it is green.',
      thread_ts: '1700000000.000100',
      parse: 'none',
    })
    expect(r.isError).toBeFalsy()
  })

  test('the owner approves: the BRIDGE posts the edited text with the token, the card ends, the thread and the agent are told', async () => {
    const { x, posts } = await start()
    const id = await deliver(x)
    const r = await reply(x, id, 'original words')
    const [card] = cards(x)
    const notesBefore = x.notes.length
    await tap(x, card as CardT, 'primary', 'edited words')
    await waitFor(() => posts.length === 1, 8000, 'the post')
    expect(posts[0]?.url).toBe('https://slack.com/api/chat.postMessage')
    expect(posts[0]?.auth).toBe(`Bearer ${SENTINEL}`)
    expect(posts[0]?.body).toEqual({ channel: 'D0123ABCD', text: 'edited words', parse: 'none' })
    await updated(x, cardId(r), 'done')
    await waitFor(() => x.notes.length > notesBefore, 8000, 'the agent notification')
    expect(x.notes.at(-1)?.content).toContain('Sent to `D0123ABCD`.')
    await waitFor(
      () => systemNotices(x).some((l) => l.startsWith('Replied in Slack as @talos_bot in DM')),
      8000,
      'the thread line',
    )
    expect(x.bridge.ctx.ledger.get(cardId(r))?.state).toBe('done')
    await waitFor(() => x.bridge.ctx.store.kvKeys(SENDING_PREFIX).length === 0, 8000, 'the mark to clear')
  })

  test('the owner says no: nothing is sent, the card ends, the thread and the agent are told', async () => {
    const { x, posts } = await start()
    const id = await deliver(x)
    await reply(x, id)
    const [card] = cards(x)
    expect(card?.allow_revise).toBe(false) // the owner edits the text on the card; there is no "ask for changes"
    const before = x.notes.length
    await tap(x, card as CardT, 'kill')
    await waitFor(() => x.bridge.ctx.ledger.get((card as CardT).id)?.state === 'done', 8000, 'the card to end')
    await waitFor(() => systemNotices(x).includes('Not sent: you chose not to send it.'), 8000, 'the notice')
    await waitFor(() => x.notes.length > before, 8000, 'the agent notification')
    expect(posts).toEqual([])
  })

  test('Slack rate-limits the post once: one retry after Retry-After, then it is sent', async () => {
    const { x, posts, slack } = await start()
    slack.answers.push(new Response('', { status: 429, headers: { 'retry-after': '0' } }))
    const id = await deliver(x)
    await reply(x, id)
    await tap(x, cards(x)[0] as CardT)
    await waitFor(() => posts.length === 2, 8000, 'the retry')
    await waitFor(() => systemNotices(x).some((l) => l.startsWith('Replied in Slack')), 8000, 'sent')
  })

  test('a timeout: "may not have been sent", the card fails, no second post', async () => {
    const { x, posts, slack } = await start()
    slack.answers.push(new DOMException('timed out', 'TimeoutError'))
    const id = await deliver(x)
    const r = await reply(x, id)
    await tap(x, cards(x)[0] as CardT)
    await updated(x, cardId(r), 'failed')
    await waitFor(() => systemNotices(x).includes(REPLY_SENTENCES.maybe), 8000, 'the notice')
    expect(posts.length).toBe(1)
  })

  test('the owner approves after the message expired or the connection was paused: nothing is sent', async () => {
    const { x, posts, slack } = await start()
    const id = await deliver(x)
    const r = await reply(x, id)
    slack.relay = bot({ status: 'paused' })
    await tap(x, cards(x)[0] as CardT)
    await updated(x, cardId(r), 'failed')
    expect(posts).toEqual([])
    await waitFor(() => systemNotices(x).some((l) => l.includes(REPLY_SENTENCES.paused)), 8000, 'the notice')
  })

  test('a second call for the same message while its card waits does not make a second card', async () => {
    const { x } = await start()
    const id = await deliver(x)
    const a = await reply(x, id)
    const b = await reply(x, id, 'another')
    expect(text(b)).toContain(cardId(a))
    expect(cards(x).length).toBe(1)
  })
})

describe('"Always allow" and the card', () => {
  test('an existing message grant does not skip a Slack card, and an Always-allow tap on it is refused', async () => {
    const { x, posts } = await start({ always: true })
    const id = await deliver(x)
    const r = await reply(x, id)
    expect(text(r)).toMatch(/^card c_/)
    const [card] = cards(x)
    const frame = await pushCardResolvePastRelay(x, card as CardT, (card as CardT).payload_hash, 'primary', {
      always: true,
    })
    const refused = await x.relay.expectFrame('error', (f) => f.ref === frame.id, { direction: 'from_bridge' })
    expect(refused.message).toContain('Always allow')
    expect(x.bridge.ctx.ledger.get((card as CardT).id)?.state).toBe('pending')
    expect(posts).toEqual([])
  })

  test("an agent's own message card that carries slack_send never sends, and the card tool refuses the key", async () => {
    const { x, posts } = await start()
    const real = await deliver(x) // a message that CAN be answered, so a send here would really go out
    const viaTool = await x.bridge.callTool('card', {
      thread_id: 'general',
      kind: 'message',
      title: 'Send it',
      primary_label: 'Send',
      kill_label: 'Kill draft',
      risk: 'high',
      origin: 'chat',
      destination: [{ label: 'To', value: 'x' }],
      payload: { slack_send: { connection: CONN, channel: 'D0123ABCD', event_id: real } },
    })
    expect(viaTool.isError).toBe(true)
    // forced into the ledger as an agent's card anyway: the tap sends nothing
    const now = new Date().toISOString()
    const forged = {
      id: newId('c'),
      thread_id: 'general',
      kind: 'message' as const,
      title: 'Send it',
      destination: [{ label: 'To', value: 'x' }],
      body: 'forged',
      body_format: 'plain' as const,
      fields: [],
      attachments: [],
      primary_label: 'Send',
      kill_label: 'Kill draft',
      allow_edit: true,
      allow_revise: true,
      risk: 'high' as const,
      origin: 'chat' as const,
      payload: { slack_send: { connection: CONN, channel: 'D0123ABCD', event_id: real } },
      payload_hash: `sha256:${'0'.repeat(64)}`,
      state: 'pending' as const,
      created_at: now,
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    } satisfies CardT
    forged.payload_hash = (await import('@talos-app/protocol')).payloadHash(bindingFrom(forged))
    x.bridge.ctx.ledger.create(forged) // actor 'agent'
    await pushCardResolvePastRelay(x, forged, forged.payload_hash, 'primary')
    await waitFor(() => x.bridge.ctx.ledger.get(forged.id)?.state !== 'pending', 8000, 'the tap')
    await new Promise((r) => setTimeout(r, t(200)))
    expect(posts).toEqual([])
  })
})

describe("with the owner's switch on", () => {
  test('no card: it posts at once, returns "Sent to", and puts a line in the thread', async () => {
    const { x, posts } = await start({ auto: true })
    const id = await deliver(x)
    const r = await reply(x, id)
    expect(r.isError, text(r)).toBeFalsy()
    expect(text(r)).toBe('Sent to `D0123ABCD`.')
    expect(cards(x)).toEqual([])
    expect(posts.length).toBe(1)
    expect(posts[0]?.auth).toBe(`Bearer ${SENTINEL}`)
    await waitFor(
      () =>
        systemNotices(x).some((l) =>
          l.startsWith('Replied in Slack as @talos_bot in DM `D0123ABCD`: Yes, it is green.'),
        ),
      8000,
      'the line',
    )
  })

  test('the thread line shows the first 80 characters and an ellipsis', async () => {
    const { x } = await start({ auto: true })
    const id = await deliver(x)
    await reply(x, id, 'a'.repeat(200))
    await waitFor(() => systemNotices(x).some((l) => l.endsWith(`${'a'.repeat(80)}…`)), 8000, 'the line')
  })

  test('every refusal still holds: a missing record, a foreign thread, another bot, a paused, a removed or an invalid connection', async () => {
    const { x, posts, slack } = await start({ auto: true })
    const id = await deliver(x)
    const refused = async (r: Awaited<ReturnType<typeof reply>>) => {
      expect(r.isError, text(r)).toBe(true)
      expect(cards(x)).toEqual([])
      expect(posts).toEqual([])
    }
    await refused(await reply(x, eid())) // no record
    await refused(await reply(x, id, 'x', 'inbox')) // another thread than the message's
    slack.relay = bot({ status: 'paused' })
    await refused(await reply(x, id))
    slack.relay = bot({ bot_user_id: 'U0OTHER99' }) // a relay that learned a different bot
    await refused(await reply(x, id))
    slack.relay = bot()
    const other = await deliver(x, { reply_to: { ...TO, team_id: 'T0OTHER99' } }) // a message of another workspace
    await refused(await reply(x, other))
    slack.relay = 'gone'
    await refused(await reply(x, id))
  })

  test('with a token that stopped working: invalid, nothing more is tried', async () => {
    const { x, posts, slack } = await start({ auto: true })
    slack.answers.push(Response.json({ ok: false, error: 'token_revoked' }))
    const id = await deliver(x)
    expect((await reply(x, id)).isError).toBe(true)
    expect((await reply(x, id)).isError).toBe(true)
    expect(posts.length).toBe(1)
    expect(x.bridge.ctx.config.config.slack_reply?.[CONN]?.status).toBe('invalid')
  })
})

describe("the owner's switch is the owner's alone", () => {
  test("an agent proposal for it is refused, and so is a patch that is not an owner's allowed field", async () => {
    const { x } = await start()
    const r = await x.bridge.callTool('config_propose', {
      thread_id: 'general',
      reason: 'turn it on',
      changes: [{ path: 'slack_auto_reply', value: { [CONN]: true } }],
    })
    expect(r.isError).toBe(true)
    expect(text(r)).toMatch(/can't be changed by you/)
    expect(x.bridge.ctx.config.config.slack_auto_reply).toBeUndefined()
  })

  test('a patch the owner did not sign (a relay or anyone else) is refused, and so are the values that are not a plain on', async () => {
    const { x } = await start()
    const { pushConfigPatchPastRelay } = await import('./helpers.ts')
    const rev = x.bridge.ctx.config.config.rev
    // unsigned: the bridge takes no config.patch that the owner's device did not sign
    x.relay.sendToBridge({ type: 'config.patch', base_rev: rev, patch: { slack_auto_reply: { [CONN]: true } } })
    // signed, but the bridge-only status key is never settable, and a made-up connection key reads as off
    await pushConfigPatchPastRelay(x, rev, { slack_reply: { [CONN]: { name: 'x', status: 'set' } } })
    await pushConfigPatchPastRelay(x, rev, { slack_auto_reply: { not_a_connection: true, [CONN]: 'yes' } })
    await new Promise((r) => setTimeout(r, t(400)))
    expect(x.bridge.ctx.config.config.slack_auto_reply ?? {}).toEqual({})
    expect(x.bridge.ctx.config.config.slack_reply?.[CONN]).toBeUndefined() // the bridge's own status key: no patch writes it
  })

  test("the owner's signed patch turns it on, and the next reply goes with no card", async () => {
    const { x, posts } = await start()
    const { pushConfigPatchPastRelay } = await import('./helpers.ts')
    const rev = x.bridge.ctx.config.config.rev
    await pushConfigPatchPastRelay(x, rev, { slack_auto_reply: { [CONN]: true } })
    await waitFor(() => x.bridge.ctx.config.config.slack_auto_reply?.[CONN] === true, 8000, 'the patch')
    const id = await deliver(x)
    expect(text(await reply(x, id))).toBe('Sent to `D0123ABCD`.')
    expect(posts.length).toBe(1)
  })
})

describe('revoke', () => {
  test('a connection that is gone: the token is deleted and the answer says so', async () => {
    const { x, items, slack } = await start()
    const id = await deliver(x)
    slack.relay = 'gone'
    const r = await reply(x, id)
    expect(text(r)).toBe(REPLY_SENTENCES.removed)
    expect(items.size).toBe(0)
  })
})

describe('restart', () => {
  test('a send card left resolved: with the mark it says "may not have been sent", without it "the bridge restarted"', async () => {
    const { x, posts } = await start()
    const a = await deliver(x)
    const b = await deliver(x)
    const ra = await reply(x, a)
    const rb = await reply(x, b)
    const ledger = x.bridge.ctx.ledger
    for (const r of [ra, rb]) {
      const card = cards(x).find((c) => c.id === cardId(r)) as CardT
      expect(
        ledger.resolve(
          { card_id: card.id, action: 'primary', payload_hash: card.payload_hash, ts: new Date().toISOString() },
          Date.now(),
          {} as never,
        ).ok,
      ).toBe(true)
    }
    x.bridge.ctx.store.kvSet(`${SENDING_PREFIX}${cardId(ra)}`, new Date().toISOString())
    await x.bridge.ctx.slackReply?.recover()
    await waitFor(() => systemNotices(x).length >= 2, 8000, 'the notices')
    const lines = systemNotices(x)
    expect(lines.some((l) => l.startsWith('It may not have been sent'))).toBe(true)
    expect(lines).toContain('Not sent: the bridge restarted before sending.')
    expect(ledger.get(cardId(ra))?.state).toBe('failed')
    expect(ledger.get(cardId(rb))?.state).toBe('failed')
    expect(x.bridge.ctx.store.kvKeys(SENDING_PREFIX)).toEqual([])
    expect(posts).toEqual([])
  })
})

describe('the token never reaches the model, the owner, the relay or the log', () => {
  test('through a card and a send, a timeout, an echoing Slack answer, the switch on, and whoami', async () => {
    const { x, posts, slack, logs } = await start()
    const seen: unknown[] = []
    slack.answers.push(
      Response.json({ ok: false, error: SENTINEL }),
      new Error(`connect failed for ${SENTINEL}`),
      new Response(SENTINEL, { status: 500 }),
    )
    for (let i = 0; i < 3; i++) {
      const id = await deliver(x)
      const r = await reply(x, id)
      seen.push(text(r))
      await tap(x, cards(x).at(-1) as CardT)
      await updated(x, cardId(r), 'failed')
    }
    seen.push(text(await x.bridge.callTool('slack_whoami', { connection: CONN })))
    expect(posts.length).toBe(3)
    const dump = everything(x, logs, seen)
    expect(dump).not.toContain('sentinelSECRET')
    expect(dump).not.toContain('xoxb-')
    // env of this process and the card payloads carry none either
    expect(JSON.stringify(process.env)).not.toContain('sentinelSECRET')
  })
})

describe("the token never reaches anything with the owner's switch on either", () => {
  test('a send with no card, a refused token and a recovery notice carry none', async () => {
    const { x, posts, slack, logs } = await start({ auto: true })
    slack.answers.push(
      Response.json({ ok: true }),
      Response.json({ ok: false, error: SENTINEL }),
      new DOMException('t', 'TimeoutError'),
    )
    const seen: unknown[] = []
    for (let i = 0; i < 3; i++) seen.push(text(await reply(x, await deliver(x))))
    expect(posts.length).toBe(3)
    await waitFor(() => systemNotices(x).length >= 3, 8000, 'the lines')
    // a send left marked by a stop is reported by recover(), and that notice carries none either
    x.bridge.ctx.store.kvSet(
      `${SENDING_PREFIX}auto-e_x-9`,
      JSON.stringify({ thread: 'general', channel: 'D0123ABCD', at: new Date().toISOString() }),
    )
    await x.bridge.ctx.slackReply?.recover()
    await waitFor(() => systemNotices(x).some((l) => l.includes('may have been sent')), 8000, 'the recovery notice')
    const dump = everything(x, logs, seen)
    expect(dump).not.toContain('sentinelSECRET')
    expect(dump).not.toContain('xoxb-')
  })
})

describe('slack_whoami', () => {
  test('answers the bot and workspace names for a connection', async () => {
    const { x } = await start()
    const r = await x.bridge.callTool('slack_whoami', { connection: CONN })
    expect(text(r)).toBe('Replies from "Support bot" go out as @talos_bot in Acme.')
  })
})

describe('R1-1: turning the switch off stops sends already queued', () => {
  test('a second send waits behind a rate-limited first; the owner turns the switch off; only the first goes out', async () => {
    const { x, posts, slack } = await start({ auto: true })
    const { pushConfigPatchPastRelay } = await import('./helpers.ts')
    slack.answers.push(new Response('', { status: 429, headers: { 'retry-after': '2' } }))
    const first = reply(x, await deliver(x), 'one')
    await waitFor(() => posts.length === 1, 8000, 'the first post, now waiting on Retry-After')
    const second = reply(x, await deliver(x), 'two')
    await new Promise((r) => setTimeout(r, t(150))) // timing-ok: lets the second call join the send queue
    const rev = x.bridge.ctx.config.config.rev
    await pushConfigPatchPastRelay(x, rev, { slack_auto_reply: { [CONN]: null } })
    await waitFor(() => x.bridge.ctx.config.config.slack_auto_reply?.[CONN] === undefined, 8000, 'the patch')
    expect(text(await first)).toBe('Sent to `D0123ABCD`.')
    const r2 = await second
    expect(r2.isError).toBe(true)
    expect(text(r2)).toContain('turned off replying without asking')
    expect(posts.map((p) => p.body.text)).toEqual(['one', 'one']) // the 429 and its one retry; "two" never went out
  })
})

describe('R1-2: a send with no card leaves a durable mark', () => {
  test('marked before the post (with the thread and channel), cleared after the thread line', async () => {
    const { x, slack } = await start({ auto: true })
    let release = () => {}
    slack.hold = new Promise<void>((r) => (release = r))
    const id = await deliver(x)
    const p = reply(x, id)
    await waitFor(() => x.bridge.ctx.store.kvKeys(`${SENDING_PREFIX}auto-${id}-`).length === 1, 8000, 'the mark')
    const [key] = x.bridge.ctx.store.kvKeys(`${SENDING_PREFIX}auto-${id}-`)
    expect(JSON.parse(x.bridge.ctx.store.kvGet(key as string) as string)).toMatchObject({
      thread: 'general',
      channel: 'D0123ABCD',
    })
    release()
    expect(text(await p)).toBe('Sent to `D0123ABCD`.')
    await waitFor(() => systemNotices(x).some((l) => l.startsWith('Replied in Slack')), 8000, 'the line')
    expect(x.bridge.ctx.store.kvKeys(SENDING_PREFIX)).toEqual([])
  })

  test("a new send never takes a leftover mark's key (a counter would restart at 1 in a new process)", async () => {
    const { x } = await start({ auto: true })
    const id = await deliver(x)
    const left = `${SENDING_PREFIX}auto-${id}-1`
    x.bridge.ctx.store.kvSet(
      left,
      JSON.stringify({ thread: 'general', channel: 'D0123ABCD', at: '2031-03-04T05:06:07.000Z' }),
    )
    expect(text(await reply(x, id))).toBe('Sent to `D0123ABCD`.')
    await waitFor(() => systemNotices(x).some((l) => l.startsWith('Replied in Slack')), 8000, 'the line')
    expect(x.bridge.ctx.store.kvKeys(SENDING_PREFIX)).toEqual([left])
  })

  test('a mark left by a stop: recover() tells the thread it may have been sent, once, and clears it', async () => {
    const { x, posts } = await start({ auto: true })
    x.bridge.ctx.store.kvSet(
      `${SENDING_PREFIX}auto-e_gone-1`,
      JSON.stringify({ thread: 'general', channel: 'D0123ABCD', at: new Date().toISOString() }),
    )
    await x.bridge.ctx.slackReply?.recover()
    await waitFor(
      () => systemNotices(x).some((l) => l.includes('may have been sent to `D0123ABCD`')),
      8000,
      'the notice',
    )
    expect(x.bridge.ctx.store.kvKeys(SENDING_PREFIX)).toEqual([])
    await x.bridge.ctx.slackReply?.recover()
    expect(systemNotices(x).filter((l) => l.includes('may have been sent')).length).toBe(1)
    expect(posts).toEqual([])
  })
})

describe('R1-3: the worker wait is longer than the main side waits', () => {
  test('the hub RPC allows slack_reply more time than main spends on it, and main answers inside that time', async () => {
    expect(RPC_TIMEOUT_BY_TOOL.slack_reply).toBeGreaterThanOrEqual(150_000)
    expect(RPC_TIMEOUT_BY_TOOL.slack_reply).toBeGreaterThan(SlackReply.RPC_BOUND_MS)
    const { x, slack } = await start({ auto: true })
    let release = () => {}
    slack.hold = new Promise<void>((r) => (release = r))
    const sr = x.bridge.ctx.slackReply as SlackReply
    sr.rpcBoundMs = t(300)
    const id = await deliver(x)
    const r = await sr.rpc('general', 'slack_reply', { thread_id: 'general', event_id: id, text: 'hi' })
    expect(r.ok).toBe(false)
    expect(r.text).toContain('may or may not have been sent')
    release()
  })
})

describe('R1-4: two calls at once for one message make one card', () => {
  test('both answers name the same card', async () => {
    const { x } = await start()
    const id = await deliver(x)
    const [a, b] = await Promise.all([reply(x, id, 'one'), reply(x, id, 'two')])
    expect(cards(x).length).toBe(1)
    expect(text(a)).toContain(cards(x)[0]?.id as string)
    expect(text(b)).toContain(cards(x)[0]?.id as string)
  })
})

describe('broadcast and user-group mentions', () => {
  const NOTIFY = 'This will notify everyone in the channel.'
  const CHANNEL_SAID = 'A channel-wide mention was sent as plain text, so it notified nobody.'
  const GROUP_SAID = 'A user-group mention was sent as plain text, so it notified nobody.'

  test.each([
    ['<!channel>', '@channel'],
    ['<!here>', '@here'],
    ['<!everyone>', '@everyone'],
    ['<!here|here>', '@here'],
    ['<!channel|channel>', '@channel'],
    ['<!EVERYONE>', '@everyone'],
    ['<!group>', '@group'],
  ])('switch on: %s goes out as plain text %s, and the agent is told', async (given, plain) => {
    const { x, posts } = await start({ auto: true })
    const r = await reply(x, await deliver(x), `Build is green ${given} please look`)
    expect(text(r)).toBe(`Sent to \`D0123ABCD\`. ${CHANNEL_SAID}`)
    expect(posts[0]?.body).toEqual({ channel: 'D0123ABCD', text: `Build is green ${plain} please look`, parse: 'none' })
  })

  test("switch on: the owner's thread line shows the text as it was sent, not the markup", async () => {
    const { x } = await start({ auto: true })
    await reply(x, await deliver(x), 'Build is green <!here> please look')
    await waitFor(() => systemNotices(x).some((l) => l.startsWith('Replied in Slack')), 8000, 'the line')
    const line = systemNotices(x).find((l) => l.startsWith('Replied in Slack')) as string
    expect(line).toContain('Build is green @here please look')
    expect(line).not.toContain('<!here>')
  })

  test.each([
    ['<!subteam^S0123ABC>', '@usergroup'],
    ['<!subteam^S0123ABC|@oncall>', '@oncall'],
    // a label Slack sent with an HTML entity: never garbled to "@RampD", and never an unescaped "&" the post might misread
    ['<!subteam^S0123ABC|R&amp;D>', '@usergroup'],
    ['<!subteam^S0123ABC|a &lt;b&gt; team>', '@usergroup'],
  ])('switch on: the user group %s goes out as %s', async (given, plain) => {
    const { x, posts } = await start({ auto: true })
    const r = await reply(x, await deliver(x), `ping ${given} now`)
    expect(text(r)).toBe(`Sent to \`D0123ABCD\`. ${GROUP_SAID}`)
    expect(posts[0]?.body.text).toBe(`ping ${plain} now`)
  })

  test('switch on: a single user mention, plain @here words and ordinary text pass unchanged, with no extra sentence', async () => {
    const { x, posts } = await start({ auto: true })
    const body = 'Hi <@U0ABC123>, @here is only words, <https://example.com|a link> and <#C0123ABCD>'
    expect(text(await reply(x, await deliver(x), body))).toBe('Sent to `D0123ABCD`.')
    expect(posts[0]?.body.text).toBe(body)
  })

  test('the post asks Slack to leave @-words alone (parse none, no link_names)', async () => {
    const { x, posts } = await start({ auto: true })
    await reply(x, await deliver(x), 'plain @channel words')
    expect(posts[0]?.body.parse).toBe('none')
    expect(posts[0]?.body).not.toHaveProperty('link_names')
    expect(posts[0]?.body.text).toBe('plain @channel words')
  })

  test('card: a broadcast passes through unchanged, and the card says plainly that it notifies everyone', async () => {
    const { x, posts } = await start()
    const r = await reply(x, await deliver(x), 'Heads up <!channel> deploy at 5')
    const [card] = cards(x)
    expect(card?.warning).toContain(NOTIFY)
    expect(card?.warning).toContain("Turn on 'Let my agent reply") // the switch hint is still there
    expect((card?.warning ?? '').length).toBeLessThanOrEqual(160)
    expect(card?.body).toBe('Heads up <!channel> deploy at 5')
    await tap(x, card as CardT)
    await waitFor(() => posts.length === 1, 8000, 'the post')
    expect(posts[0]?.body.text).toBe('Heads up <!channel> deploy at 5') // the owner saw the warning and approved it as written
    await updated(x, cardId(r), 'done')
  })

  test('card: an ordinary reply has no such warning, a user-group mention does', async () => {
    const { x } = await start()
    await reply(x, await deliver(x), 'hello <@U0ABC123>')
    await reply(x, await deliver(x), 'hello <!subteam^S0123ABC>')
    const [a, b] = cards(x)
    expect(a?.warning).not.toContain(NOTIFY)
    expect(b?.warning).toContain(NOTIFY)
  })

  test('card: an edit that ADDS a broadcast the card did not warn about is sent as plain text, and the agent is told', async () => {
    const { x, posts } = await start()
    const r = await reply(x, await deliver(x), 'all good')
    const [card] = cards(x)
    expect(card?.warning).not.toContain(NOTIFY)
    const before = x.notes.length
    await tap(x, card as CardT, 'primary', 'all good <!everyone> really')
    await waitFor(() => posts.length === 1, 8000, 'the post')
    expect(posts[0]?.body.text).toBe('all good @everyone really')
    await updated(x, cardId(r), 'done')
    await waitFor(() => x.notes.length > before, 8000, 'the agent notification')
    expect(x.notes.at(-1)?.content).toContain(CHANNEL_SAID)
  })

  test('the token stays out of everything on these paths', async () => {
    const { x, logs } = await start({ auto: true })
    const seen = [text(await reply(x, await deliver(x), 'hey <!here>'))]
    await waitFor(() => systemNotices(x).some((l) => l.startsWith('Replied in Slack')), 8000, 'the line')
    const dump = everything(x, logs, seen)
    expect(dump).not.toContain('sentinelSECRET')
    expect(dump).not.toContain('xoxb-')
  })
})
