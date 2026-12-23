// An open AskUserQuestion (Claude Code runs the PermissionRequest hook for it) is mirrored on the phone AT ONCE as a card per question; the
// owner's signed tap goes back as the agent's answer (the hook's `updatedInput.answers`); after the unblock time the agent is told exactly
// "No answer yet; carry on with other work and ask again later" so it can go on; a question answered at the terminal sends nothing. Real hub
// and bridge, real hub socket, and (last describe) the real kit hook. No real claude.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  askTakesFiles,
  type CardT,
  type DialogCardPayloadT,
  NEEDS_YOU_FEATURE,
  newId,
  sha256Hex,
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { NO_ANSWER_YET } from '../src/permission/question-words.ts'
import { copyToInbox } from '../src/worker/inbox.ts'
import { eventually, type Harness, sleep, startHarness } from './helpers.ts'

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

async function start(unblockMs?: number, more: Record<string, unknown> = {}) {
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      permission_relay: true,
      ...more,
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
const payloadOf = (c: CardT) =>
  c.payload as { subject: string; options: string[]; free_text: number; thread: string; dialog_kind: string }
const quiet = () => sleep(t(300)) // timing-ok: negative window: nothing more is sent

describe('the mirror is immediate', () => {
  test('the moment the hook asks, a card per question is out in the default thread, with the question, its options and Other; the agent is not answered yet', async () => {
    const x = await start()
    const call = hook(x.home, permLine(asked(Q1, Q2)))
    await eventually(() => expect(questionCards(x)).toHaveLength(2))
    const [a, b] = questionCards(x) as [CardT, CardT]
    expect(payloadOf(a)).toMatchObject({
      subject: 'Which colour?',
      options: ['Red', 'Blue', 'Other…'],
      free_text: 2,
      dialog_kind: 'agent_question',
    })
    expect(payloadOf(b)).toMatchObject({ subject: 'Which size?', options: ['Small', 'Large', 'Other…'] })
    expect(a.thread_id).toBe(x.bridge.ctx.config.config.default_thread)
    expect(call.lines).toHaveLength(0)
    expect(cardsOf(x, 'permission')).toHaveLength(0) // not the ordinary Allow/Deny card
  })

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
})

describe('a phone answer is the agent’s answer', () => {
  test('a tap on an option: the hook is answered with that label, and the card says it was sent', async () => {
    const x = await start()
    const call = hook(x.home, permLine(asked(Q1)))
    await eventually(() => expect(questionCards(x)).toHaveLength(1))
    const card = questionCards(x)[0] as CardT
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 1 })
    const a = await call.result
    expect(a).toMatchObject({
      t: 'perm_result',
      id: 'req-q1',
      decision: 'answer',
      answers: { 0: 'Blue' },
    })
    await eventually(() =>
      expect(updates(x, card.id).some((u) => u.state === 'done' && u.result?.text === 'Answer sent')).toBe(true),
    )
  })

  test('Other takes the owner’s own words, signed in the tap', async () => {
    const x = await start()
    const call = hook(x.home, permLine(asked(Q1)))
    await eventually(() => expect(questionCards(x)).toHaveLength(1))
    const card = questionCards(x)[0] as CardT
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 2, text: 'Green, please' })
    expect(await call.result).toMatchObject({ decision: 'answer', answers: { 0: 'Green, please' } })
  })

  test('two questions: the agent is answered only when both are', async () => {
    const x = await start()
    const call = hook(x.home, permLine(asked(Q1, Q2)))
    await eventually(() => expect(questionCards(x)).toHaveLength(2))
    const [a, b] = questionCards(x) as [CardT, CardT]
    await x.app.resolveCard(b, 'primary', b.payload_hash, { choice: 1 })
    await quiet()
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
    for (const extra of [{ choice: 7 }, { choice: 0, text: 'sneaky' }, { choice: 2 }, {}]) {
      await x.app.resolveCard(card, 'primary', card.payload_hash, extra)
    }
    await quiet()
    expect(x.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
    expect(call.lines).toHaveLength(0)
    await x.app.resolveCard(card, 'kill', card.payload_hash) // a Kill is no answer either
    await quiet()
    expect(x.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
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
  const pathsIn = (answer: string) => [...answer.matchAll(/: "([^"]+)"/g)].map((m) => m[1] as string)
  /** One question of Main's or of a thread's session, and its card. */
  const askOne = async (x: Harness, thread?: string, answer_files = true) => {
    const decided = x.bridge.ctx.permission.onHookRequest(
      {
        ...(thread ? { thread } : {}),
        ...(answer_files ? { answer_files: true } : {}),
        tool_name: 'AskUserQuestion',
        tool_input: asked(Q1),
      },
      new AbortController().signal,
    )
    await eventually(() => expect(questionCards(x)).toHaveLength(1))
    return { decided, card: questionCards(x)[0] as CardT }
  }

  test('words and two files: the agent gets the words, then where each file is on the Mac, and the card says so', async () => {
    const x = await start()
    const { decided, card } = await askOne(x)
    const attachments = [
      uploaded(x, 'the "blue"\none.png', 'picture'),
      uploaded(x, 'plan.pdf', 'pages', 'application/pdf'),
    ]
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 2, text: 'Like this', attachments })
    const answer = (await decided).answers?.[0] ?? ''
    expect(answer).toStartWith('Like this\n\nAttached image "the \'blue\' one.png": "')
    expect(askTakesFiles(card.payload as DialogCardPayloadT)).toBe(true) // so the app offers it
    expect(answer).toContain('\nAttached file "plan.pdf": "')
    expect(pathsIn(answer).map((p) => readFileSync(p, 'utf8'))).toEqual(['picture', 'pages'])
    await eventually(() =>
      expect(updates(x, card.id).find((u) => u.state === 'done')?.result?.text).toBe('Answer sent with 2 files'),
    )
  })

  test('a thread session is given a copy in its own folder, which it can read', async () => {
    const x = await start()
    const { decided, card } = await askOne(x, 'trip')
    const attachments = [uploaded(x, 'a.png', 'picture')]
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 2, attachments })
    const [path] = pathsIn((await decided).answers?.[0] ?? '')
    expect(path).toStartWith(join(x.bridge.ctx.paths.inbox, 'trip'))
    expect(readFileSync(path as string, 'utf8')).toBe('picture')
  })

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

  /** Every download waits until `go` is called. */
  const holdDownloads = (x: Harness) => {
    const { media } = x.bridge.ctx
    const download = media.download.bind(media)
    let go: () => void = () => {}
    const held = new Promise<void>((r) => {
      go = r
    })
    let asked = 0
    media.download = async (ref) => {
      asked++
      await held
      return download(ref)
    }
    return { go, asked: () => asked }
  }

  test('the question runs out while its file is on the way: the card says expired, never sent, so the app keeps the file', async () => {
    const x = await start(t(400))
    const { decided, card } = await askOne(x)
    const hold = holdDownloads(x)
    const attachments = [uploaded(x, 'a.png', 'picture')]
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 2, attachments })
    expect((await decided).answers?.[0]).toBe(NO_ANSWER_YET)
    hold.go()
    await quiet()
    expect(updates(x, card.id).map((u) => u.state)).not.toContain('done')
    expect(updates(x, card.id).at(-1)?.state).toBe('expired')
  })

  test('files on a plain button, or on a card that is not a question: refused, the card stays', async () => {
    const x = await start()
    const { card } = await askOne(x)
    const attachments = [uploaded(x, 'a.png', 'picture')]
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 0, attachments })
    void x.bridge.ctx.permission.onHookRequest(
      { tool_name: 'Bash', tool_input: { command: 'touch a' } },
      new AbortController().signal,
    )
    await eventually(() => expect(cardsOf(x, 'permission')).toHaveLength(1))
    const other = cardsOf(x, 'permission')[0] as CardT
    await x.app.resolveCard(other, 'primary', other.payload_hash, { attachments })
    await quiet()
    expect(x.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
    expect(x.bridge.ctx.ledger.get(other.id)?.state).toBe('pending')
  })
})

describe('ten minutes without an answer', () => {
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
    expect(NO_ANSWER_YET).toBe(
      '(No answer from the owner. This is Talos, not the owner.) No answer yet; carry on with other work and ask again later.',
    )
    expect(NO_ANSWER_YET.startsWith('(No answer from the owner. This is Talos, not the owner.) ')).toBe(true)
    await eventually(() =>
      expect(updates(x, b.id).some((u) => u.state === 'expired' && u.reason === 'unblocked')).toBe(true),
    )
    await quiet()
    expect(call.lines).toHaveLength(1) // once
  })

  test('a late phone tap after the unblock does nothing: the card is closed and nothing more reaches the agent', async () => {
    const x = await start(t(300))
    const call = hook(x.home, permLine(asked(Q1)))
    await eventually(() => expect(questionCards(x)).toHaveLength(1))
    const card = questionCards(x)[0] as CardT
    expect(await call.result).toMatchObject({ decision: 'answer', answers: { 0: NO_ANSWER_YET } })
    await eventually(() => expect(x.bridge.ctx.ledger.get(card.id)?.state).toBe('expired'))
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 1 })
    await quiet()
    expect(x.bridge.ctx.ledger.get(card.id)?.state).toBe('expired')
    expect(call.lines).toHaveLength(1)
    expect(updates(x, card.id).some((u) => u.state === 'done')).toBe(false)
  })
})

describe('a question answered at the terminal sends nothing', () => {
  test('the hook ends (Claude Code stopped it): the cards close, no answer is sent, and the unblock timer never fires', async () => {
    const x = await start(t(400))
    const call = hook(x.home, permLine(asked(Q1)))
    await eventually(() => expect(questionCards(x)).toHaveLength(1))
    const card = questionCards(x)[0] as CardT
    call.send({ t: 'perm_over', id: 'req-q1', why: 'parent' })
    call.close()
    await eventually(() => expect(x.bridge.ctx.ledger.get(card.id)?.state).toBe('expired'))
    expect(updates(x, card.id).some((u) => u.state === 'expired' && u.reason === 'prompt_over')).toBe(true)
    await sleep(t(700)) // timing-ok: past the unblock time: it must not fire
    expect(call.lines).toHaveLength(0)
    expect(x.bridge.ctx.permission.openCount).toBe(0)
  })

  test('a withdrawn two-question prompt never marks the first answer sent', async () => {
    const x = await start()
    const call = hook(x.home, permLine(asked(Q1, Q2)))
    await eventually(() => expect(questionCards(x)).toHaveLength(2))
    const [first, second] = questionCards(x) as [CardT, CardT]
    await x.app.resolveCard(first, 'primary', first.payload_hash, { choice: 0 })
    await eventually(() => expect(x.bridge.ctx.ledger.get(first.id)?.state).not.toBe('pending'))
    call.close()
    expect(await call.result).toBeNull()
    await eventually(() => expect(x.bridge.ctx.ledger.get(second.id)?.state).toBe('expired'))
    expect(call.lines).toHaveLength(0)
    expect(updates(x, first.id).some((u) => u.state === 'done' && u.result?.text === 'Answer sent')).toBe(false)
  })
})

describe('everything else is as it was', () => {
  test('an input that is not the AskUserQuestion shape is an ordinary permission card', async () => {
    const x = await start()
    hook(x.home, permLine({ questions: 'nope' }, { id: 'req-q9' }))
    await eventually(() => expect(cardsOf(x, 'permission').length).toBeGreaterThan(0))
    expect(questionCards(x)).toHaveLength(0)
  })

  test('another tool’s permission prompt is the permission card, never a question card, and is not unblocked by time', async () => {
    const x = await start(t(200))
    const call = hook(x.home, permLine({ command: 'touch a' }, { tool_name: 'Bash', id: 'req-b1' }))
    await eventually(() => expect(cardsOf(x, 'permission').length).toBeGreaterThan(0))
    await sleep(t(600)) // timing-ok: past the question unblock time: a permission prompt never answers itself
    expect(questionCards(x)).toHaveLength(0)
    expect(call.lines).toHaveLength(0)
  })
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
    Bun.spawn(['python3', KIT], {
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

  test('a phone answer: the hook prints allow with the SAME questions and the answers, and nothing else', async () => {
    const x = await start()
    const proc = run(x.home, asked(Q1, Q2))
    await eventually(() => expect(questionCards(x)).toHaveLength(2))
    const [a, b] = questionCards(x) as [CardT, CardT]
    await x.app.resolveCard(a, 'primary', a.payload_hash, { choice: 1 })
    await x.app.resolveCard(b, 'primary', b.payload_hash, { choice: 2, text: 'Medium' })
    expect(await proc.exited).toBe(0)
    const out = JSON.parse(await new Response(proc.stdout).text())
    expect(out).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          behavior: 'allow',
          updatedInput: { questions: [Q1, Q2], answers: { 'Which colour?': 'Blue', 'Which size?': 'Medium' } },
        },
      },
    })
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

  test('the hook takes the option by its index only when the input has it; typed words are still one clipped line', () => {
    const input = { questions: [{ question: 'Q', options: [{ label: ' A\n1 ' }, { label: 'B' }, 'odd'] }] }
    const cases: [unknown, unknown, unknown][] = [
      [{ 0: 'A 1' }, { 0: 0 }, { Q: ' A\n1 ' }],
      [{ 0: ' two\nlines ' }, undefined, { Q: 'two lines' }], // an older bridge, or the owner's own words
      [{ 0: 'z'.repeat(4100) }, {}, { Q: 'z'.repeat(4000) }],
      // an index that names no option of this input: that answer is dropped, never guessed from the text
      ...[2, 3, -1, true, '0', 0.5, null].map((c): [unknown, unknown, unknown] => [{ 0: 'B' }, { 0: c }, {}]),
      [{}, { 0: 1 }, {}], // an index with no answer is no answer
      [{ 0: 'B' }, 'nope', { Q: 'B' }],
    ]
    const py = Bun.spawnSync(
      [
        'python3',
        '-c',
        `import importlib.util,json,sys\nspec=importlib.util.spec_from_file_location('pr', sys.argv[1])\nm=importlib.util.module_from_spec(spec)\nspec.loader.exec_module(m)\nq,cases=json.loads(sys.argv[2])\nprint(json.dumps([m.answers_of(a,q,c) for a,c in cases]))`,
        KIT,
        JSON.stringify([input, cases.map(([a, c]) => [a, c ?? null])]),
      ],
      { env: { PATH: process.env.PATH ?? '' } },
    )
    expect(new TextDecoder().decode(py.stderr)).toBe('')
    expect(JSON.parse(new TextDecoder().decode(py.stdout))).toEqual(cases.map(([, , want]) => want))
  })

  test('an answer that names a question the input did not ask is dropped; an answer for none prints nothing (the prompt stays)', async () => {
    const x = await start()
    const proc = run(x.home, asked(Q1))
    await eventually(() => expect(questionCards(x)).toHaveLength(1))
    // the bridge side cannot be made to lie from here, so drive the hook's own check directly
    const py = Bun.spawnSync(
      [
        'python3',
        '-c',
        `import importlib.util,sys\nspec=importlib.util.spec_from_file_location('pr', ${JSON.stringify(KIT)})\nm=importlib.util.module_from_spec(spec)\nspec.loader.exec_module(m)\nprint(m.answers_of({'0':' Blue\\n x ','5':'x','a':'y',3:'y'}, {'questions':[{'question':'Which colour?'}]}))\nprint(m.answers_of({'1':'x'}, {'questions':[{'question':'Which colour?'}]}))\nprint(m.answers_of('nope', None))`,
      ],
      { env: { PATH: process.env.PATH ?? '' } },
    )
    const lines = new TextDecoder().decode(py.stdout).trim().split('\n')
    expect(lines).toEqual(["{'Which colour?': 'Blue  x'}", '{}', '{}'])
    proc.kill()
  })
})

// ---- review fixes (the card never refuses on the question; a restarted bridge; answers by index; the pane reader) ----

const longQuestion = (n: number) =>
  `${'Which of these should the plan start from? '.repeat(Math.ceil(n / 41))}`.slice(0, n)

describe('a question the card must show as it is (never refuse on it)', () => {
  test('a 200-character question gets its card, whole, and its answer goes back by position', async () => {
    const x = await start()
    const q = { ...Q1, question: longQuestion(200) }
    const decided = x.bridge.ctx.permission.onHookRequest(
      { thread: 'trip', tool_name: 'AskUserQuestion', tool_input: asked(q) },
      new AbortController().signal,
    )
    await eventually(() => expect(questionCards(x)).toHaveLength(1))
    const card = questionCards(x)[0] as CardT
    expect(payloadOf(card).subject).toBe(q.question.trim())
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 0 })
    expect(await decided).toMatchObject({ decision: 'answer', answers: { 0: 'Red' } })
  })

  test('no card could be sent: the ask stays open for the timer, but the pane reader is NOT held off (its card is the only one possible)', async () => {
    const x = await start(t(2_000))
    Object.assign(x.bridge.ctx.transport, { sendDurable: () => Promise.reject(new Error('relay down')) })
    const decided = x.bridge.ctx.permission.onHookRequest(
      { thread: 'trip', tool_name: 'AskUserQuestion', tool_input: asked(Q1) },
      new AbortController().signal,
    )
    await quiet()
    expect(x.bridge.ctx.questions?.pendingFor('trip')).toBe(false)
    expect(await decided).toMatchObject({ reason: 'unblocked' })
  })

  test('no card can be sent: the agent is still released after the unblock time (it is never left waiting for ever)', async () => {
    const x = await start(t(300))
    Object.assign(x.bridge.ctx.transport, { sendDurable: () => Promise.reject(new Error('relay down')) })
    const decided = await x.bridge.ctx.permission.onHookRequest(
      { thread: 'trip', tool_name: 'AskUserQuestion', tool_input: asked(Q1, Q2) },
      new AbortController().signal,
    )
    expect(decided).toMatchObject({
      decision: 'answer',
      reason: 'unblocked',
      answers: { 0: NO_ANSWER_YET, 1: NO_ANSWER_YET },
    })
    expect(x.bridge.ctx.ledger.get((questionCards(x)[0] as CardT | undefined)?.id ?? '')?.state ?? 'expired').not.toBe(
      'pending',
    )
  })
})

describe('a multi-select question', () => {
  const QM = { ...Q1, multiSelect: true }
  test('is offered as a card and a tap answers it like any other', async () => {
    const x = await start()
    const decided = x.bridge.ctx.permission.onHookRequest(
      { thread: 'trip', tool_name: 'AskUserQuestion', tool_input: asked(QM) },
      new AbortController().signal,
    )
    await eventually(() => expect(questionCards(x)).toHaveLength(1))
    const card = questionCards(x)[0] as CardT
    expect(payloadOf(card).options).toEqual(['Red', 'Blue', 'Other…'])
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 1 })
    expect(await decided).toMatchObject({ decision: 'answer', answers: { 0: 'Blue' } })
  })
})

describe('the pane reader makes no second card for a question the phone already has', () => {
  const ASK_PANE_ID = 'Qq5Qm8ZtRx3Cw9PkNa2HdB'
  const iso = (ms: number) => new Date(ms).toISOString()
  async function startPane() {
    h = await startHarness({
      relay: { relayFeatures: ['schedules/1', 'thread-sessions/1', NEEDS_YOU_FEATURE] },
      config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
        ...c,
        permission_relay: true,
        dedicated: { enabled: true },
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
    h.bridge.ctx.permission.setHookTimings({ graceMs: 150 })
    h.bridge.ctx.permission.setSessionPids([SESSION_PID])
    h.bridge.ctx.permission.setClientVersion(() => '2.1.312')
    return h
  }
  const showOnPane = (x: Harness) => {
    const now = x.bridge.ctx.clock.now()
    writeFileSync(
      join(x.home, 'workers.json'),
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: iso(now), workers_supported: true },
        threads: {
          trip: {
            state: 'live',
            session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
            tmux: 't-trip',
            pane_pid: 0,
            cwd: x.home,
            error: null,
            dialog: {
              id: ASK_PANE_ID,
              kind: 'agent_question',
              subject: 'Which colour?',
              options: ['Red', 'Blue', 'Other…', 'Chat about this'],
              cursor: null,
              free_text: 2,
              seen_at: iso(now),
              expires_at: iso(now + 900_000),
            },
          },
        },
      }),
    )
    x.bridge.optionCTick()
  }
  const paneCards = (x: Harness) =>
    cardsOf(x, 'dialog').filter((c) => (c.payload as { dialog_id?: string }).dialog_id === ASK_PANE_ID)

  test('the pane card arriving while the phone question waits, and in the seconds after it was answered, is not made', async () => {
    const x = await startPane()
    const decided = x.bridge.ctx.permission.onHookRequest(
      { thread: 'trip', tool_name: 'AskUserQuestion', tool_input: asked(Q1) },
      new AbortController().signal,
    )
    await eventually(() => expect(questionCards(x)).toHaveLength(1))
    showOnPane(x)
    await quiet()
    expect(paneCards(x)).toHaveLength(0)
    const card = questionCards(x)[0] as CardT
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 0 })
    await decided
    // the screen still shows the question for a moment: the reader sees it again
    showOnPane(x)
    await quiet()
    expect(paneCards(x)).toHaveLength(0)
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
    Bun.spawn(['python3', KIT], {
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
  async function standIn(
    script: (n: number, msg: Record<string, unknown>, sock: Socket, hub: { restartAfter(ms: number): void }) => void,
  ) {
    const dir = mkdtempSync(join(tmpdir(), 'qh'))
    dirs.push(dir)
    mkdirSync(join(dir, 'run'))
    writeFileSync(join(dir, 'bridge.pid'), JSON.stringify({ pid: process.pid, started_at: '', instance: 'test' }))
    const path = join(dir, 'run', 'hub.sock')
    let n = 0
    const seen: Record<string, unknown>[] = []
    let server: Server
    const listen = () =>
      new Promise<void>((resolve) => {
        server = createServer((sock) => {
          let buf = ''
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
    const hub = {
      restartAfter: (ms: number) => {
        server.close()
        setTimeout(() => void listen(), ms)
      },
    }
    await listen()
    return { dir, seen }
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
    const hub = await standIn((n, msg, sock) => {
      if (n === 1) {
        writeFileSync(join(dir, 'bridge.pid'), JSON.stringify({ pid: 1, started_at: '', instance: 'other' }))
        setTimeout(() => {
          writeFileSync(join(dir, 'bridge.pid'), JSON.stringify({ pid: process.pid, started_at: '', instance: 'test' }))
        }, t(1_600)) // timing-ok: the takeover ends after the hook's second try and before its third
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
  })

  test('the FIRST attempt against a socket that is not the bridge in bridge.pid still sends nothing and does not retry', async () => {
    const hub = await standIn((_n, _msg, sock) => sock.destroy())
    writeFileSync(join(hub.dir, 'bridge.pid'), JSON.stringify({ pid: 1, started_at: '', instance: 'other' }))
    const proc = spawnHook(hub.dir, 'AskUserQuestion', asked(Q1))
    expect(await proc.exited).toBe(0)
    expect(await new Response(proc.stdout).text()).toBe('')
    expect(hub.seen).toHaveLength(0)
  })

  test('any other tool’s prompt is NOT asked again when the connection drops', async () => {
    const hub = await standIn((_n, _msg, sock) => sock.destroy())
    const proc = spawnHook(hub.dir, 'Bash', { command: 'touch a' })
    expect(await proc.exited).toBe(0)
    expect(await new Response(proc.stdout).text()).toBe('')
    expect(hub.seen).toHaveLength(1)
  })

  test('an `answer` for a tool that is not AskUserQuestion is ignored: nothing is printed, the prompt stays', async () => {
    const hub = await standIn((_n, msg, sock) => {
      sock.write(
        `${JSON.stringify({ t: 'perm_result', id: msg.id, decision: 'answer', reason: 'owner', answers: { 0: 'Blue' } })}\n`,
      )
    })
    const proc = spawnHook(hub.dir, 'Bash', { command: 'touch a' })
    expect(await proc.exited).toBe(0)
    expect(await new Response(proc.stdout).text()).toBe('')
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
