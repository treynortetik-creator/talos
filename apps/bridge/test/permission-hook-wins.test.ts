import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import type { CardT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { eventually, type Harness, startHarness } from './helpers.ts'

setDefaultTimeout(t(30_000))

const SESSION_PID = 4_242_424
const main = { pid: SESSION_PID, cwd: '/srv/proj' }
const RULES = [{ tool: 'Bash', content: 'touch probe-*' }]
const SUGGEST = { rules: RULES }
const touch = { command: 'touch probe-1' }
const PREVIEW = '{"command": "touch probe-1"}'
const relayParams = (input: string, request_id = 'abcde') => ({
  request_id,
  tool_name: 'Bash',
  description: 'Run it',
  input_preview: input,
})
const RELAY_IDS = new Set(['abcde', 'fghij', 'mnopq'])

let h: Harness | undefined
const sockets: { destroy(): void }[] = []
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy()
  await h?.stop()
  h = undefined
})

async function start() {
  h = await startHarness({
    config: ((c: Record<string, unknown>) => ({ ...c, permission_relay: true })) as never,
  })
  h.bridge.ctx.permission.setHookTimings({ graceMs: 150 })
  h.bridge.ctx.permission.setSessionPids([SESSION_PID])
  h.bridge.ctx.permission.setClientVersion(() => '2.1.312')
  writeFileSync(join(h.home, 'bridge.pid'), JSON.stringify({ pid: process.pid, started_at: '', instance: 'test' }), {
    mode: 0o600,
  })
  return h
}

type Answer = Record<string, unknown> & { t: string; id: string; decision: string }
function rawCall(home: string, line: Record<string, unknown>) {
  const sock = createConnection(join(home, 'run', 'hub.sock'))
  sockets.push(sock)
  sock.setEncoding('utf8')
  let buf = ''
  let settle: (a: Answer | null) => void = () => {}
  const result = new Promise<Answer | null>((r) => {
    settle = r
  })
  sock.on('data', (d: string) => {
    buf += d
    const nl = buf.indexOf('\n')
    if (nl >= 0) settle(JSON.parse(buf.slice(0, nl)) as Answer)
  })
  sock.on('close', () => settle(null))
  sock.on('error', () => settle(null))
  sock.on('connect', () => sock.write(`${JSON.stringify(line)}\n`))
  return { result, close: () => sock.destroy() }
}

const permLine = (extra: Record<string, unknown> = {}, input: unknown = touch, id = 'req-1') => ({
  t: 'perm',
  id,
  tool_name: 'Bash',
  tool_input: input,
  ...extra,
})
const offerLine = (id = 'req-1', input: unknown = touch) => permLine({ ...main, suggest: SUGGEST }, input, id)

const created = (x: Harness) =>
  x.relay.frames
    .filter(
      (f) => f.direction === 'from_bridge' && f.frame.type === 'card.create' && f.frame.card.kind === 'permission',
    )
    .map((f) => (f.frame as { card: CardT }).card)
const isRelay = (c: CardT) => RELAY_IDS.has((c.payload as { request_id?: string }).request_id ?? '')
const hookCards = (x: Harness) => created(x).filter((c) => !isRelay(c))
const relayCards = (x: Harness) => created(x).filter(isRelay)
const expiredUpdate = (x: Harness, cardId: string) =>
  x.relay.frames.find(
    (f) =>
      f.direction === 'from_bridge' &&
      f.frame.type === 'card.update' &&
      f.frame.card_id === cardId &&
      f.frame.state === 'expired',
  )?.frame as { reason?: string } | undefined
const nextHookCard = async (x: Harness, n = 1): Promise<CardT> => {
  await eventually(() => expect(hookCards(x).length).toBeGreaterThanOrEqual(n))
  return hookCards(x)[n - 1] as CardT
}
const spy = (x: Harness) => {
  const sent: unknown[] = []
  x.bridge.ctx.permission.setSender(async (v) => {
    sent.push(v)
  })
  return sent
}
describe('a Main-session hook with an offer: the hook card wins', () => {
  test('5. the hook card cannot be sent: the relay card is NOT replaced and still answers over the channel', async () => {
    const x = await start()
    const sent = spy(x)
    await x.bridge.ctx.permission.onRequest(relayParams(PREVIEW))
    const relay = relayCards(x)[0] as CardT
    const tr = x.bridge.ctx.transport as unknown as { sendDurable: (f: unknown) => Promise<unknown> }
    const real = tr.sendDurable
    tr.sendDurable = function (this: unknown, f: unknown) {
      const fr = f as { type: string; card?: { kind: string; payload?: { request_id?: string } } }
      if (
        fr.type === 'card.create' &&
        fr.card?.kind === 'permission' &&
        !RELAY_IDS.has(fr.card.payload?.request_id ?? '')
      )
        return Promise.reject(new Error('relay down'))
      return real.call(this, f)
    }
    const r = await rawCall(x.home, offerLine()).result
    expect(r).toMatchObject({ decision: 'none', reason: 'send_failed' })
    expect(x.bridge.ctx.ledger.get(relay.id)?.state).toBe('pending')
    expect(expiredUpdate(x, relay.id)).toBeUndefined()
    await x.app.resolveCard(relay, 'primary', relay.payload_hash)
    await eventually(() => expect(sent).toEqual([{ request_id: 'abcde', behavior: 'allow' }]))
  })
})

describe('with no usable offer, the twin path is exactly what it was', () => {
  test('a hook that is not the Main session (no pid) never replaces or suppresses a relay card', async () => {
    const x = await start()
    await x.bridge.ctx.permission.onRequest(relayParams(PREVIEW))
    const call = rawCall(x.home, permLine({ suggest: SUGGEST })) // no pid: not provably the channel's session
    const card = await nextHookCard(x)
    expect(created(x)).toHaveLength(2)
    expect(x.bridge.ctx.ledger.get((relayCards(x)[0] as CardT).id)?.state).toBe('pending')
    await x.app.resolveCard(card, 'kill', card.payload_hash)
    expect(await call.result).toMatchObject({ decision: 'deny' })
  })
})

describe('the hook ends without an answer: the prompt is still open, so the channel card comes back', () => {
  const rebuilt = (x: Harness) =>
    relayCards(x).filter((c) => (c.payload as { request_id: string }).request_id === 'abcde')
  const relayIdsOf = (x: Harness) => relayCards(x).map((c) => (c.payload as { request_id: string }).request_id)

  test('S1-2. a twin was replaced, then the hook is killed before it answered: the relay card is back and answers', async () => {
    const x = await start()
    const sent = spy(x)
    await x.bridge.ctx.permission.onRequest(relayParams(PREVIEW))
    const first = relayCards(x)[0] as CardT
    const call = rawCall(x.home, offerLine())
    await nextHookCard(x)
    await eventually(() => expect(expiredUpdate(x, first.id)?.reason).toBe('replaced_by_hook'))
    call.close() // the hook dies (or Claude Code ends it) with no answer
    await eventually(() => expect(rebuilt(x)).toHaveLength(2))
    const again = rebuilt(x)[1] as CardT
    expect(again.id).not.toBe(first.id)
    expect(again.warning).toBeUndefined()
    await x.app.resolveCard(again, 'primary', again.payload_hash)
    await eventually(() => expect(sent).toEqual([{ request_id: 'abcde', behavior: 'allow' }]))
  })

  test('F2. two identical calls, the second hook never connects: its prompt has a card, and a dead first hook gives its claimed request back', async () => {
    const x = await start()
    const sent = spy(x)
    const callA = rawCall(x.home, offerLine('req-1'))
    await nextHookCard(x)
    await x.bridge.ctx.permission.onRequest(relayParams(PREVIEW, 'abcde')) // claimed by hook A
    await x.bridge.ctx.permission.onRequest(relayParams(PREVIEW, 'fghij')) // prompt B: its hook never comes: a card of its own
    expect(relayIdsOf(x)).toEqual(['fghij'])
    callA.close()
    await eventually(() => expect(relayIdsOf(x)).toEqual(['fghij', 'abcde']))
    const back = relayCards(x)[1] as CardT
    await x.app.resolveCard(back, 'primary', back.payload_hash)
    await eventually(() => expect(sent).toEqual([{ request_id: 'abcde', behavior: 'allow' }]))
  })
})
