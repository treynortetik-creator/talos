// The sender loop: a durable outbox, the same id on every try, a fresh timestamp each time, and what each answer means.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { type CardT, PEER_RETRY_HOURS } from '@talos-app/protocol'
import { t, waitFor } from '@talos-app/testkit'
import { Bridge } from '../../src/bridge.ts'
import { loadEnv } from '../../src/config.ts'
import { createLogger } from '../../src/log.ts'
import { PEER_RECORD_KEEP_MS } from '../../src/peer/ledger.ts'
import { HARNESS_START_MS } from '../helpers.ts'
import { type Install, install, linkBoth, rowsOf } from './helpers.ts'

// two installs start (the harness's own waits) before a test's own waits begin
setDefaultTimeout(t(30_000))

let a: Install | undefined
let b: Install | undefined
let extra: Bridge | undefined
afterEach(async () => {
  await extra?.stop()
  await a?.stop()
  await b?.stop()
  a = b = extra = undefined
})

async function pair() {
  a = await install({ to: () => b })
  b = await install({ to: () => a })
  await linkBoth(a, b)
  return { a, b }
}
const send = (h: Install, args: Record<string, unknown> = {}) =>
  h.bridge.callTool('peer_send', { peer: 'work', text: 'a message', label: 'TASK', ...args })

const askCards = (h: Install) =>
  h.relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.raw.type === 'card.create')
    .map((f) => f.raw.card as CardT)
    .filter((c) => (c.payload as { peer_address?: unknown } | undefined)?.peer_address !== undefined)
const moveLink = (h: Install, url: string) =>
  h.bridge.ctx.config.update((c) => ({ ...c, peers: c.peers.map((p) => (p.name === 'work' ? { ...p, url } : p)) }))
const linkOf = (h: Install) => h.bridge.ctx.config.config.peers.find((p) => p.name === 'work')?.url as string
const outboxRows = (h: Install) =>
  h.bridge.ctx.store.db.query('SELECT state, detail, url FROM peer_outbox ORDER BY created_at').all() as Array<{
    state: string
    detail: string | null
    url: string | null
  }>

const waitForFirstRetry = (h: Install) =>
  waitFor(() => h.calls.length === 1 && h.clock.pending > 0, t(4000), 'first try and retry timer')

const waitForApprovedSend = (h: Install) =>
  waitFor(() => h.calls.length === 2 && outboxRows(h)[0]?.state !== 'pending', t(4000), 'the approved send to settle')

test('a message that could not go within the retry window is given up, and the owner is told', async () => {
  const { a, b } = await pair()
  b.relay.peers.refuse = { status: 503, error: 'unavailable' }
  await send(a)
  await waitForFirstRetry(a)
  a.clock.advance(PEER_RETRY_HOURS * 3600_000 - 1_000) // the last try that fits: the next would be too late
  const told = `Gave up sending a message to work after ${PEER_RETRY_HOURS} hours`
  await waitFor(() => rowsOf(a).some((r) => r.includes(told)), t(4000), 'the row')
})

describe('the address behind a name changes while a message waits (T32)', () => {
  /** A message that could not go (503), then the link is moved to another address. */
  async function waiting() {
    const { a, b } = await pair()
    b.relay.peers.refuse = { status: 503, error: 'unavailable' }
    await send(a)
    await waitForFirstRetry(a)
    const old = linkOf(a)
    const moved = `${old}?moved=1`
    moveLink(a, moved)
    b.relay.peers.refuse = null
    a.clock.advance(60_000)
    return { a, b, old, moved }
  }

  test(
    'a yes in the app sends it to the new address, once',
    async () => {
      const { a, b, moved } = await waiting()
      await waitFor(() => askCards(a).length === 1, t(4000), 'the ask')
      const card = askCards(a)[0] as CardT
      await a.app.resolveCard(card, 'primary', card.payload_hash)
      await waitForApprovedSend(a)
      expect(a.calls[1]?.status).toBe(200)
      await waitFor(() => b.peerNotes().length === 1, t(4000), 'landed')
      expect(outboxRows(a)[0]).toMatchObject({ state: 'sent', url: moved })
      await a.app.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'done', { direction: 'in' })
    },
    HARNESS_START_MS * 2 + t(40_000),
  )

  test(
    'a yes is not honoured when the address changed again since the card: nothing is sent',
    async () => {
      const { a, old } = await waiting()
      await waitFor(() => askCards(a).length === 1, t(4000), 'the ask')
      const card = askCards(a)[0] as CardT
      moveLink(a, `${old}?moved=2`)
      await a.app.resolveCard(card, 'primary', card.payload_hash)
      await a.app.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'failed', { direction: 'in' })
      expect(a.calls).toHaveLength(1)
    },
    HARNESS_START_MS * 2 + t(40_000),
  )
})

describe('the sender loop', () => {
  test(
    'the outbox survives a restart, and the retry keeps the same id',
    async () => {
      const { a, b } = await pair()
      b.relay.peers.refuse = { status: 503, error: 'unavailable' }
      await send(a)
      await waitFor(() => a.calls.length === 1, t(4000), 'first')
      const id = a.calls[0]?.id
      await a.bridge.stop() // the Mac restarts
      b.relay.peers.refuse = null
      const calls: Array<{ id: string }> = []
      extra = await Bridge.create({
        env: loadEnv({ TALOS_APP_HOME: a.home, TALOS_APP_RELAY_URL: a.relay.httpUrl, TALOS_APP_BRIDGE: '1' }),
        logger: createLogger(null, 'error', () => {}),
        peers: {
          secrets: a.secrets,
          clock: a.clock,
          fetch: async (url, init) => {
            calls.push({ id: String((init.headers as Record<string, string>)['webhook-id']) })
            return fetch(`${b?.relay.httpUrl}${new URL(url).pathname}`, init as RequestInit)
          },
        },
      })
      extra.start()
      a.clock.advance(60_000)
      await waitFor(() => calls.length === 1, t(4000), 'the retry after the restart')
      expect(calls[0]?.id).toBe(id as string)
      await waitFor(() => (b as Install).peerNotes().length === 1, t(4000), 'landed')
    },
    HARNESS_START_MS * 2 + t(40_000),
  )

  test(
    'log lines never carry the text or the secret',
    async () => {
      const lines: string[] = []
      a = await install({ to: () => b })
      b = await install({ to: () => a })
      await linkBoth(a, b)
      const ctx = a.bridge.ctx
      for (const level of ['info', 'warn', 'error'] as const) {
        const orig = ctx.log[level].bind(ctx.log)
        ctx.log[level] = ((m: string, f?: Record<string, unknown>) => {
          lines.push(`${m} ${JSON.stringify(f ?? {})}`)
          return orig(m, f)
        }) as never
      }
      b.relay.peers.refuse = { status: 503, error: 'unavailable' }
      const secretText = 'the plan involves the blue folder and the tall ladder'
      await send(a, { text: secretText })
      await waitFor(() => a?.calls.length === 1, t(4000), 'try')
      const secret = [...a.secrets.data.values()][0] as string
      for (const l of lines) {
        expect(l).not.toContain(secretText)
        expect(l).not.toContain(secret)
      }
    },
    HARNESS_START_MS * 2 + t(30_000),
  )
})

describe('periodic retention of the peer outbox (#1028)', () => {
  test('a message still waiting to go is kept however old it is', async () => {
    const { a, b } = await pair()
    b.relay.peers.refuse = { status: 503, error: 'unavailable' }
    await send(a)
    await waitForFirstRetry(a)
    a.bridge.ctx.peers?.ledger.prune(a.clock.now() + PEER_RECORD_KEEP_MS + 3600_000)
    expect(outboxRows(a).map((r) => r.state)).toEqual(['pending'])
  })
})
