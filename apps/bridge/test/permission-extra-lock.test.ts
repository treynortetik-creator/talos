// With the extra lock on, a permission card for a path edit (Edit, Write, MultiEdit, NotebookEdit) offers Allow once only:
// a session or Always rule for a path would make that path a sandbox write root. Lock off: unchanged.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { type CardT, permissionCardAllowsPrimary, sessionRulesHash } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { mainLock } from '../src/supervisor/launch-notes.ts'
import { eventually, type Harness, startHarness } from './helpers.ts'

setDefaultTimeout(t(30_000))

const SUGGEST = { rules: [{ tool: 'Edit', content: '/home/alex/**' }] }
const HASH = sessionRulesHash(SUGGEST.rules)

let h: Harness | undefined
const cleanup: (() => void)[] = []
afterEach(async () => {
  mainLock.applied = true
  for (const c of cleanup.splice(0)) c()
  await h?.stop()
  h = undefined
})

async function start(lock: boolean) {
  h = await startHarness({
    config: ((c: Record<string, unknown>) => ({
      ...c,
      permission_relay: true,
      ...(lock ? { os_sandbox: true } : {}),
    })) as never,
  })
  h.bridge.ctx.permission.setHookTimings({ graceMs: 150 })
  h.bridge.ctx.permission.setClientVersion(() => '2.1.312')
  writeFileSync(join(h.home, 'bridge.pid'), JSON.stringify({ pid: process.pid, started_at: '', instance: 'test' }), {
    mode: 0o600,
  })
  return h
}

type Answer = Record<string, unknown> & { t: string; id: string; decision: string }
function rawCall(home: string, line: Record<string, unknown>) {
  const sock = createConnection(join(home, 'run', 'hub.sock'))
  cleanup.push(() => sock.destroy())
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
  return { result }
}

const perm = (id: string, tool_name: string, extra: Record<string, unknown> = {}) => ({
  ...extra,
  t: 'perm',
  id,
  tool_name,
  tool_input:
    tool_name === 'Edit'
      ? { file_path: '/home/alex/x.txt', old_string: 'a', new_string: 'b' }
      : { command: 'touch probe-1', description: 'make a probe file' },
  suggest: tool_name === 'Edit' ? SUGGEST : { rules: [{ tool: 'Bash', content: 'touch probe-*' }] },
})
const permissionCards = (x: Harness) =>
  x.relay.frames.filter(
    (f) => f.direction === 'from_bridge' && f.frame.type === 'card.create' && f.frame.card.kind === 'permission',
  )
const hookCard = async (x: Harness): Promise<CardT> => {
  let found: CardT | undefined
  await eventually(() => {
    found = permissionCards(x)
      .map((f) => (f.frame as { card: CardT }).card)
      .find((c) => (c.payload as { request_id?: string }).request_id !== 'abcde')
    expect(found).toBeDefined()
  })
  return found as CardT
}

describe('path edit cards while the extra lock is on', () => {
  test('lock on: the card offers Allow once only and says why; a session tap is a plain allow', async () => {
    const x = await start(true)
    const call = rawCall(x.home, perm('p1', 'Edit'))
    const card = await hookCard(x)
    expect('session_allow' in card).toBe(false)
    expect(
      (card.payload as { description: string }).description.startsWith(
        'The extra lock is on, so this can only be allowed once.',
      ),
    ).toBe(true)
    await x.app.resolveCard(card, 'primary', card.payload_hash, { session: true, session_hash: HASH })
    expect(await call.result).toEqual({ t: 'perm_result', id: 'p1', decision: 'allow', reason: 'owner' })
  })
  test('lock on: another tool keeps its offer; lock off: the edit card is unchanged', async () => {
    let x = await start(true)
    rawCall(x.home, perm('p1', 'Bash'))
    expect((await hookCard(x)).session_allow).toBeDefined()
    await x.stop()
    h = undefined
    x = await start(false)
    rawCall(x.home, perm('p1', 'Edit'))
    const card = await hookCard(x)
    expect(card.session_allow).toEqual(SUGGEST)
    expect((card.payload as { description: string }).description).not.toContain('only be allowed once')
  })
  test('the line is not said for Main started with --settings, and is for Main otherwise', async () => {
    let x = await start(true)
    x.bridge.ctx.permission.setSessionPids([process.pid])
    // Main, locked: the line is there; Main started with the owner's own --settings: not locked, so no line and the offer stays
    mainLock.applied = false
    rawCall(x.home, perm('p1', 'Edit', { pid: process.pid, peer_pid: process.pid }))
    const card = await hookCard(x)
    expect((card.payload as { description: string }).description).not.toContain('only be allowed once')
    expect(card.session_allow).toMatchObject(SUGGEST)
    await x.stop()
    h = undefined
    mainLock.applied = true
    x = await start(true)
    x.bridge.ctx.permission.setSessionPids([process.pid])
    rawCall(x.home, perm('p2', 'Edit', { pid: process.pid, peer_pid: process.pid }))
    expect((await hookCard(x)).payload).toMatchObject({ description: expect.stringContaining('only be allowed once') })
  })
  // the Mac app starts Main (not this bridge's supervisor), so it says in a file whether Main's lock was applied
  test("the Mac's main-lock.json saying unlocked keeps Main's offer; applied (or absent) keeps the once-only line", async () => {
    const x = await start(true)
    x.bridge.ctx.permission.setSessionPids([process.pid])
    mkdirSync(join(x.home, 'guards'), { recursive: true })
    writeFileSync(join(x.home, 'guards', 'main-lock.json'), '{"applied":false}')
    rawCall(x.home, perm('p1', 'Edit', { pid: process.pid, peer_pid: process.pid }))
    const card = await hookCard(x)
    expect((card.payload as { description: string }).description).not.toContain('only be allowed once')
    expect(card.session_allow).toMatchObject(SUGGEST)
    await x.stop()
    h = undefined
    const y = await start(true)
    y.bridge.ctx.permission.setSessionPids([process.pid])
    mkdirSync(join(y.home, 'guards'), { recursive: true })
    writeFileSync(join(y.home, 'guards', 'main-lock.json'), '{"applied":true}')
    rawCall(y.home, perm('p2', 'Edit', { pid: process.pid, peer_pid: process.pid }))
    expect((await hookCard(y)).payload).toMatchObject({ description: expect.stringContaining('only be allowed once') })
  })
})
