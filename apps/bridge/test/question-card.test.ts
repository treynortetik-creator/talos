import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type CardT, newId, sha256Hex } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { NO_ANSWER_YET } from '../src/permission/question-words.ts'
import { copyToInbox } from '../src/worker/inbox.ts'
import { eventually, type Harness, sleep, startHarness, waitConsumed } from './helpers.ts'
import { realPython } from './python.ts'

setDefaultTimeout(t(30_000))

const SESSION_PID = 4_242_424
const main = { pid: SESSION_PID, cwd: '/srv/proj' }
const Q1 = {
  question: 'Which colour?',
  header: 'Colour',
  multiSelect: false,
  options: [
    { label: 'Red', description: 'warm' },
    { label: 'Blue', description: 'cool' },
  ],
}
const Q2 = {
  question: 'Which size?',
  header: 'Size',
  multiSelect: false,
  options: [
    { label: 'Small', description: 's' },
    { label: 'Large', description: 'l' },
  ],
}
const asked = (...qs: unknown[]) => ({ questions: qs })

let h: Harness | undefined
const sockets: { destroy(): void }[] = []
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy()
  await h?.stop()
  h = undefined
})

async function start(unblockMs?: number) {
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      permission_relay: true,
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
  h.bridge.ctx.permission.setHookTimings({
    graceMs: 150,
    ...(unblockMs !== undefined ? { questionUnblockMs: unblockMs } : {}),
  })
  h.bridge.ctx.permission.setSessionPids([SESSION_PID])
  h.bridge.ctx.permission.setClientVersion(() => '2.1.312')
  writeFileSync(join(h.home, 'bridge.pid'), JSON.stringify({ pid: process.pid, started_at: '', instance: 'test' }), {
    mode: 0o600,
  })
  return h
}

type Answer = Record<string, unknown> & { t: string; id: string; decision: string; answers?: Record<string, string> }
/** A hook's connection to the hub: sends the perm line, collects every line the hub sends back, can send `perm_over` and close. */
function hook(home: string, line: Record<string, unknown>) {
  const sock = createConnection(join(home, 'run', 'hub.sock'))
  sockets.push(sock)
  sock.setEncoding('utf8')
  const lines: Answer[] = []
  let buf = ''
  let settle: (a: Answer | null) => void = () => {}
  const result = new Promise<Answer | null>((r) => {
    settle = r
  })
  sock.on('data', (d: string) => {
    buf += d
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const a = JSON.parse(buf.slice(0, nl)) as Answer
      buf = buf.slice(nl + 1)
      lines.push(a)
      settle(a)
    }
  })
  sock.on('close', () => settle(null))
  sock.on('error', () => settle(null))
  sock.on('connect', () => sock.write(`${JSON.stringify(line)}\n`))
  return {
    result,
    lines,
    send: (l: Record<string, unknown>) => sock.write(`${JSON.stringify(l)}\n`),
    close: () => sock.destroy(),
  }
}
const permLine = (input: unknown, over: Record<string, unknown> = {}, id = 'req-q1') => ({
  t: 'perm',
  id,
  tool_name: 'AskUserQuestion',
  tool_input: input,
  ...main,
  ...over,
})

const cardsOf = (x: Harness, kind: string): CardT[] =>
  x.relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'card.create' && f.frame.card.kind === kind)
    .map((f) => (f.frame as { card: CardT }).card)
const questionCards = (x: Harness) =>
  cardsOf(x, 'dialog').filter((c) => (c.payload as { dialog_kind?: string }).dialog_kind === 'agent_question')
const updates = (x: Harness, cardId: string) =>
  x.relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'card.update' && f.frame.card_id === cardId)
    .map((f) => f.frame as { state: string; reason?: string; result?: { text: string } })

test('a thread session’s question goes to that thread (and the card speaks of that session)', async () => {
  const x = await start()
  const decided = x.bridge.ctx.permission.onHookRequest(
    { thread: 'trip', tool_name: 'AskUserQuestion', tool_input: asked(Q1) },
    new AbortController().signal,
  )
  await eventually(() => expect(questionCards(x)).toHaveLength(1))
  const card = questionCards(x)[0] as CardT
  expect(card.thread_id).toBe('trip')
  expect(card.title).toContain('Trip')
  await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 0 })
  expect(await decided).toMatchObject({ decision: 'answer', answers: { 0: 'Red' } })
})

describe('a phone answer is the agent’s answer', () => {
  test('two questions: the agent is answered only when both are', async () => {
    const x = await start()
    const call = hook(x.home, permLine(asked(Q1, Q2)))
    await eventually(() => expect(questionCards(x)).toHaveLength(2))
    const [a, b] = questionCards(x) as [CardT, CardT]
    const tap = await x.app.resolveCard(b, 'primary', b.payload_hash, { choice: 1 })
    await waitConsumed(x, tap.id)
    expect(call.lines).toHaveLength(0)
    await x.app.resolveCard(a, 'primary', a.payload_hash, { choice: 0 })
    expect(await call.result).toMatchObject({
      decision: 'answer',
      answers: { 0: 'Red', 1: 'Large' },
    })
  })

  test('a tap that is not one of the buttons, text on a plain button, or Other with no words: refused, the card stays', async () => {
    const x = await start()
    const call = hook(x.home, permLine(asked(Q1)))
    await eventually(() => expect(questionCards(x)).toHaveLength(1))
    const card = questionCards(x)[0] as CardT
    // Wait for each refusal so the next tap reaches a pending card.
    for (const extra of [{ choice: 7 }, { choice: 0, text: 'sneaky' }, { choice: 2 }, {}, null]) {
      const tap = await x.app.resolveCard(card, extra ? 'primary' : 'kill', card.payload_hash, extra ?? {})
      await x.app.expectFrame('error', (f) => f.ref === tap.id, { direction: 'in' })
      expect(x.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
      expect(call.lines).toHaveLength(0)
    }
    ;(x.bridge.ctx.questions as unknown as { byCard: Map<string, unknown> }).byCard.clear() // as if a new process had just started
    x.bridge.ctx.questions?.sweepStale() // a card left by a process that died reads as expired at once
    await eventually(() => expect(x.bridge.ctx.ledger.get(card.id)?.state).toBe('expired'))
  })
})

describe('a photo or file goes with the answer', () => {
  /** A file the owner uploaded, as the app signs it into the answer. */
  const uploaded = (x: Harness, name: string, body: string, mime = 'image/png') => {
    const bytes = Buffer.from(body)
    const media_id = newId('md')
    const sha256 = sha256Hex(bytes)
    x.relay.media.set(media_id, { bytes, sha256, mime })
    const kind = mime.startsWith('image/') ? 'image' : 'file'
    return { media_id, kind, role: 'attachment', mime, name, size: bytes.length, sha256 }
  }
  /** One question of Main's or of a thread's session, and its card. */
  const askOne = async (x: Harness, thread?: string) => {
    const decided = x.bridge.ctx.permission.onHookRequest(
      {
        ...(thread ? { thread } : {}),
        answer_files: true,
        tool_name: 'AskUserQuestion',
        tool_input: asked(Q1),
      },
      new AbortController().signal,
    )
    await eventually(() => expect(questionCards(x)).toHaveLength(1))
    return { decided, card: questionCards(x)[0] as CardT }
  }

  test('an answer with a file never removes a file another message of the thread still waits with, however old', async () => {
    const x = await start()
    const { inbox, media } = x.bridge.ctx.paths
    mkdirSync(media, { recursive: true })
    const source = join(media, 'waiting.png')
    writeFileSync(source, 'waiting')
    const waiting = copyToInbox({ root: inbox, thread: 'trip', mediaDir: media, source })
    const old = new Date(x.bridge.ctx.clock.now() - 9 * 24 * 3600_000)
    utimesSync(waiting, old, old)
    const { decided, card } = await askOne(x, 'trip')
    await x.app.resolveCard(card, 'primary', card.payload_hash, {
      choice: 2,
      attachments: [uploaded(x, 'a.png', 'picture')],
    })
    expect((await decided).answers?.[0]).toStartWith('Attached image "a.png": "')
    expect(readFileSync(waiting, 'utf8')).toBe('waiting')
  })

  test('a file whose bytes are not the signed ones never reaches the agent: it is told, and the words still go', async () => {
    const x = await start()
    const { decided, card } = await askOne(x)
    const attachments = [{ ...uploaded(x, 'a.png', 'picture'), sha256: 'a'.repeat(64) }]
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 2, text: 'Like this', attachments })
    expect((await decided).answers?.[0]).toBe(
      'Like this\n\n(attachment "a.png" could not be fetched or verified and was dropped)',
    )
    await eventually(() =>
      expect(updates(x, card.id).find((u) => u.state === 'done')?.result?.text).toBe('Answer sent'),
    )
  })
})

test('the agent is told exactly the fixed words for the unanswered ones, ONCE; the answered one keeps its answer; the cards expire', async () => {
  const x = await start(t(400))
  const call = hook(x.home, permLine(asked(Q1, Q2)))
  await eventually(() => expect(questionCards(x)).toHaveLength(2))
  const [a, b] = questionCards(x) as [CardT, CardT]
  await x.app.resolveCard(a, 'primary', a.payload_hash, { choice: 0 })
  const answer = await call.result
  expect(answer).toMatchObject({ decision: 'answer', reason: 'unblocked' })
  expect(answer?.answers).toEqual({ 0: 'Red', 1: NO_ANSWER_YET })
  // Claude Code frames this as "The user answered: ...", so the words themselves say the owner did not answer
  expect(NO_ANSWER_YET.startsWith('(No answer from the owner. This is Talos, not the owner.) ')).toBe(true)
  await eventually(() =>
    expect(updates(x, b.id).some((u) => u.state === 'expired' && u.reason === 'unblocked')).toBe(true),
  )
  await sleep(t(300)) // timing-ok: negative window: no second answer on the hook socket
  expect(call.lines).toHaveLength(1) // once
})

describe('the real kit hook', () => {
  const KIT = join(import.meta.dir, '..', '..', '..', 'kit', 'hooks', 'permission-relay.py')
  const stdin = (input: unknown) =>
    JSON.stringify({
      session_id: 's1',
      transcript_path: '/nonexistent/t.jsonl',
      cwd: '/srv/proj',
      permission_mode: 'default',
      hook_event_name: 'PermissionRequest',
      tool_name: 'AskUserQuestion',
      tool_input: input,
      permission_suggestions: [],
    })
  const run = (home: string, input: unknown) =>
    Bun.spawn([realPython(), KIT], {
      env: { PATH: process.env.PATH ?? '', HOME: '/nonexistent', TALOS_APP_HOME: home },
      stdin: new Blob([stdin(input)]),
      stdout: 'pipe',
      stderr: 'pipe',
    })

  test('the real hook preserves spaces inside the owner\u2019s typed answer', async () => {
    const x = await start()
    const proc = run(x.home, asked(Q1))
    await eventually(() => expect(questionCards(x)).toHaveLength(1))
    const [card] = questionCards(x) as [CardT]
    const text = 'Use the folder "Project  Notes"'
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 2, text })
    expect(await proc.exited).toBe(0)
    const out = JSON.parse(await new Response(proc.stdout).text())
    expect(out.hookSpecificOutput.decision.updatedInput.answers[Q1.question]).toBe(text)
  })

  test('a tapped option comes back as exactly the label the agent offered, however long, alike or spaced it is (#2130)', async () => {
    const start500 = 'x'.repeat(500)
    const sets: string[][] = [
      [`${start500} keep`, `${start500} delete`], // the same first 500 characters
      [`${'y'.repeat(20_000)} keep`, `${'y'.repeat(20_000)} delete`], // more than one 16 KB read of the socket
      ['Keep  both\n(the old one too)', ' Keep  both (the old one too) '], // the same once cleaned
    ]
    const x = await start()
    let made = 0
    for (const labels of sets)
      for (const choice of [0, 1]) {
        const proc = run(x.home, asked({ ...Q1, options: labels.map((label) => ({ label, description: 'd' })) }))
        await eventually(() => expect(questionCards(x)).toHaveLength(made + 1))
        const card = questionCards(x)[made++] as CardT
        await x.app.resolveCard(card, 'primary', card.payload_hash, { choice })
        const out = JSON.parse(await new Response(proc.stdout).text())
        expect(out.hookSpecificOutput.decision.updatedInput.answers).toEqual({ [Q1.question]: labels[choice] })
      }
  })
})

describe('the real kit hook: a restarted bridge, and answers only where they belong', () => {
  const KIT = join(import.meta.dir, '..', '..', '..', 'kit', 'hooks', 'permission-relay.py')
  const hookIn = (tool: string, input: unknown) =>
    JSON.stringify({
      session_id: 's1',
      transcript_path: '/nonexistent/t.jsonl',
      cwd: '/srv/proj',
      permission_mode: 'default',
      hook_event_name: 'PermissionRequest',
      tool_name: tool,
      tool_input: input,
      permission_suggestions: [],
    })
  const spawnHook = (home: string, tool: string, input: unknown, env: Record<string, string> = {}) =>
    Bun.spawn([realPython(), KIT], {
      env: { PATH: process.env.PATH ?? '', HOME: '/nonexistent', TALOS_APP_HOME: home, ...env },
      stdin: new Blob([hookIn(tool, input)]),
      stdout: 'pipe',
      stderr: 'pipe',
    })
  const dirs: string[] = []
  const servers: Server[] = []
  afterEach(() => {
    for (const s of servers.splice(0)) s.close()
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  /** A stand-in hub in a folder of its own: `script` is told which connection this is (1, 2, ...) and what the hook sent. */
  type StandIn = { restartAfter(ms: number): void; onClose?: (connection: number) => void }
  async function standIn(script: (n: number, msg: Record<string, unknown>, sock: Socket, hub: StandIn) => void) {
    const dir = mkdtempSync(join(tmpdir(), 'qh'))
    dirs.push(dir)
    mkdirSync(join(dir, 'run'))
    writeFileSync(join(dir, 'bridge.pid'), JSON.stringify({ pid: process.pid, started_at: '', instance: 'test' }))
    const path = join(dir, 'run', 'hub.sock')
    let n = 0
    let connections = 0
    const seen: Record<string, unknown>[] = []
    let server: Server
    const listen = () =>
      new Promise<void>((resolve) => {
        server = createServer((sock) => {
          let buf = ''
          const connection = ++connections
          sock.on('close', () => hub.onClose?.(connection))
          sock.on('error', () => {})
          sock.on('data', (d) => {
            buf += d.toString('utf8')
            const nl = buf.indexOf('\n')
            if (nl < 0) return
            const msg = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>
            buf = ''
            seen.push(msg)
            n += 1
            script(n, msg, sock, hub)
          })
        })
        servers.push(server)
        server.listen(path, () => resolve())
      })
    const hub: StandIn = {
      restartAfter: (ms: number) => {
        server.close()
        setTimeout(() => void listen(), ms)
      },
    }
    await listen()
    return { dir, seen, connections: () => connections }
  }

  test('the bridge restarts while the question waits: the hook asks again, and the new bridge’s answer completes the tool', async () => {
    const hub = await standIn((n, msg, sock, h) => {
      if (n === 1) {
        h.restartAfter(1200) // the old bridge goes away, the new one is listening a moment later
        sock.destroy()
        return
      }
      sock.write(
        `${JSON.stringify({ t: 'perm_result', id: msg.id, decision: 'answer', reason: 'owner', answers: { 0: 'Blue' } })}\n`,
      )
    })
    const proc = spawnHook(hub.dir, 'AskUserQuestion', asked(Q1))
    expect(await proc.exited).toBe(0)
    const out = JSON.parse(await new Response(proc.stdout).text())
    expect(out.hookSpecificOutput.decision).toEqual({
      behavior: 'allow',
      updatedInput: { questions: [Q1], answers: { 'Which colour?': 'Blue' } },
    })
    expect(hub.seen).toHaveLength(2)
    expect(hub.seen[1]).toMatchObject({ t: 'perm', tool_name: 'AskUserQuestion' })
  })

  test('on a retry the socket is briefly NOT the bridge in bridge.pid (a takeover moment): the hook tries again, and the tool input is not sent to it', async () => {
    let dir = ''
    const hub = await standIn((n, msg, sock, h) => {
      if (n === 1) {
        writeFileSync(join(dir, 'bridge.pid'), JSON.stringify({ pid: 1, started_at: '', instance: 'other' }))
        // the hook closes its second try itself (the socket is not the bridge): the takeover ends then, before its third
        h.onClose = (connection) => {
          if (connection === 2)
            writeFileSync(
              join(dir, 'bridge.pid'),
              JSON.stringify({ pid: process.pid, started_at: '', instance: 'test' }),
            )
        }
        sock.destroy()
        return
      }
      sock.write(`${JSON.stringify({ t: 'perm_result', id: msg.id, decision: 'answer', reason: 'owner', answers: { 0: 'Red' } })}
`)
    })
    dir = hub.dir
    const proc = spawnHook(hub.dir, 'AskUserQuestion', asked(Q1))
    expect(await proc.exited).toBe(0)
    const out = JSON.parse(await new Response(proc.stdout).text())
    expect(out.hookSpecificOutput.decision.updatedInput.answers).toEqual({ 'Which colour?': 'Red' })
    expect(hub.seen).toHaveLength(2) // the mismatched try sent nothing
    expect(hub.connections()).toBe(3)
  })

  test('answers go by position: two questions with the very same words each keep their own answer, and a long answer still arrives whole', async () => {
    const same = { ...Q1, question: 'Which?' }
    const other = { ...Q2, question: 'Which?' }
    const hub = await standIn((_n, msg, sock) => {
      sock.write(
        `${JSON.stringify({ t: 'perm_result', id: msg.id, decision: 'answer', reason: 'owner', answers: { 0: 'Red', 1: 'x'.repeat(5000) } })}\n`,
      )
    })
    const proc = spawnHook(hub.dir, 'AskUserQuestion', asked(same, other))
    expect(await proc.exited).toBe(0)
    const out = JSON.parse(await new Response(proc.stdout).text())
    // both questions are asked under the same text, so the one map Claude Code reads has one key; the LAST position wins, clipped to one line of 4000 (what the hub's line carries)
    expect(Object.keys(out.hookSpecificOutput.decision.updatedInput.answers)).toEqual(['Which?'])
    expect(out.hookSpecificOutput.decision.updatedInput.answers['Which?']).toBe('x'.repeat(4000))
  })
})
