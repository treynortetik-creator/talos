import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CardT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { eventually, type Harness, sleep, startHarness } from './helpers.ts'

setDefaultTimeout(t(30_000))

const SID = '9a7c1e52-0b3d-4f6a-8c21-5d4e3f2a1b00'
const ID = 'toolu_01AAAAAAAAAAAAAAAAAAAAAA'
const OTHER = 'toolu_01BBBBBBBBBBBBBBBBBBBBBB'
const tmps: string[] = []
const tmp = (p: string) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), p)))
  tmps.push(d)
  return d
}
const transcriptIn = (root: string) => {
  const dir = join(root, 'projects', '-srv-proj')
  mkdirSync(dir, { recursive: true })
  return join(dir, `${SID}.jsonl`)
}
const result = (id: string) =>
  `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } })}\n`
const use = (id: string) =>
  `${JSON.stringify({ type: 'assistant', message: { id: 'msg_1', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'touch probe-1' } }] } })}\n`

const SESSION_PID = 4_242_424
const main = { pid: SESSION_PID, cwd: '/srv/proj' }
const touch = { command: 'touch probe-1' }
const PREVIEW = '{"command": "touch probe-1"}'
const relayParams = (request_id = 'abcde') => ({
  request_id,
  tool_name: 'Bash',
  description: 'Run it',
  input_preview: PREVIEW,
})
const RELAY_IDS = new Set(['abcde', 'fghij'])

const sockets: { destroy(): void }[] = []
let h: Harness | undefined
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy()
  await h?.stop()
  h = undefined
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true })
})

async function start() {
  h = await startHarness({
    config: ((c: Record<string, unknown>) => ({ ...c, permission_relay: true })) as never,
  })
  h.bridge.ctx.permission.setHookTimings({ graceMs: 150, watchMs: 40 })
  h.bridge.ctx.permission.setSessionPids([SESSION_PID])
  h.bridge.ctx.permission.setClientVersion(() => '2.1.312')
  writeFileSync(join(h.home, 'bridge.pid'), JSON.stringify({ pid: process.pid, started_at: '', instance: 'test' }), {
    mode: 0o600,
  })
  return h
}
type Answer = Record<string, unknown> & { t: string; id: string; decision: string }
function hook(home: string, line: Record<string, unknown>) {
  const sock = createConnection(join(home, 'run', 'hub.sock'))
  sockets.push(sock)
  sock.setEncoding('utf8')
  let buf = ''
  let settle: (a: Answer | null) => void = () => {}
  const answer = new Promise<Answer | null>((r) => {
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
  return { answer, close: () => sock.destroy() }
}
/** A Main hook line with NO session offer (a plain channel prompt). */
const plain = (transcript: string | undefined, over: Record<string, unknown> = {}) => ({
  t: 'perm',
  id: 'req-1',
  tool_name: 'Bash',
  tool_input: touch,
  session_id: SID,
  ...main,
  ...(transcript ? { tool_use_id: ID, transcript_path: transcript } : {}),
  ...over,
})

const created = (x: Harness) =>
  x.relay.frames
    .filter(
      (f) => f.direction === 'from_bridge' && f.frame.type === 'card.create' && f.frame.card.kind === 'permission',
    )
    .map((f) => (f.frame as { card: CardT }).card)
const isRelay = (c: CardT) => RELAY_IDS.has((c.payload as { request_id?: string }).request_id ?? '')
const relayCards = (x: Harness) => created(x).filter(isRelay)
const expiredReason = (x: Harness, cardId: string) =>
  (
    x.relay.frames.find(
      (f) =>
        f.direction === 'from_bridge' &&
        f.frame.type === 'card.update' &&
        f.frame.card_id === cardId &&
        f.frame.state === 'expired',
    )?.frame as { reason?: string } | undefined
  )?.reason
const watching = (x: Harness) => (x.bridge.ctx.permission as unknown as { watches: Map<string, unknown> }).watches.size
const quiet = () => sleep(t(400)) // timing-ok: negative window: the card must stay, nothing else is raised
const pendingPerm = (x: Harness) => x.bridge.ctx.ledger.list('pending').filter((r) => r.binding.kind === 'permission')

/** The channel card is out; then a plain Main hook arrives with the transcript: it is answered relay_carries_it. */
async function carried(x: Harness, line: (f: string) => Record<string, unknown>, content = use(ID)) {
  const f = transcriptIn(tmp('ch-'))
  writeFileSync(f, content)
  await x.bridge.ctx.permission.onRequest(relayParams())
  const card = relayCards(x)[0] as CardT
  const call = hook(x.home, line(f))
  expect(await call.answer).toMatchObject({ t: 'perm_result', decision: 'none', reason: 'relay_carries_it' })
  return { f, card, call }
}

describe('a plain channel card is closed by its own call’s result', () => {
  test('the hook is answered relay_carries_it; the result for the id then closes the CHANNEL card as prompt_over', async () => {
    const x = await start()
    const { f, card } = await carried(x, (p) => plain(p))
    await eventually(() => expect(watching(x)).toBe(1))
    appendFileSync(f, result(ID))
    await eventually(() => expect(expiredReason(x, card.id)).toBe('prompt_over'))
    expect(watching(x)).toBe(0)
    expect(pendingPerm(x)).toHaveLength(0)
    expect(x.bridge.ctx.permission.openCount).toBe(0) // its request id is closed: a late tap is refused
  })
})

const lineFor = (f: string, id: string, tool: string) => plain(f, { id, tool_use_id: tool })

describe('pairing follows identity: any other note with the same tool and input in the window blocks the watch', () => {
  test('crossed order: the first hook takes the first note before the second is noted, the second hook takes the second: neither card is watched', async () => {
    const x = await start()
    const f = transcriptIn(tmp('ch-'))
    writeFileSync(f, use(ID) + use(OTHER))
    await x.bridge.ctx.permission.onRequest(relayParams('abcde')) // c1
    const b = hook(x.home, lineFor(f, 'req-b', OTHER))
    expect(await b.answer).toMatchObject({ reason: 'relay_carries_it' })
    await x.bridge.ctx.permission.onRequest(relayParams('fghij')) // c2, noted after B took c1
    const a = hook(x.home, lineFor(f, 'req-a', ID))
    expect(await a.answer).toMatchObject({ reason: 'relay_carries_it' })
    appendFileSync(f, result(ID)) // A is answered at the terminal
    await quiet()
    expect(pendingPerm(x)).toHaveLength(2) // B's prompt is still open: its card must not be closed
    expect(watching(x)).toBe(0)
  })
})
