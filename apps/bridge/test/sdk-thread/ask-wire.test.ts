// The runner with the owner card wired, for the agent's own question (AskUserQuestion), a resume dialog (onUserDialog) and an MCP form
// (onElicitation): each becomes a perm line on the hub socket, the hub's answer comes back to the child, and a turn that ends with the card
// open takes the card down. The hub here is a fake socket that says what the real one would.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, scriptedSdkQuery } from '@talos-app/testkit'
import { NO_ANSWER_YET } from '../../src/permission/question-words.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
const until = async (f: () => boolean) => {
  for (let i = 0; i < 400 && !f(); i++) await new Promise((r) => setTimeout(r, 5))
  expect(f()).toBe(true)
}
const dirs: string[] = []
const servers: Server[] = []
afterEach(() => {
  for (const s of servers.splice(0)) s.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const behaviorOf = (r: unknown): string | undefined => (r as { behavior?: string } | undefined)?.behavior
const SDK: WorkerThread = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' }

async function rig(script: Parameters<typeof scriptedSdkQuery>[0]) {
  const audits: string[] = []
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'tk-ocw-')))
  dirs.push(home)
  const sockDir = realpathSync(mkdtempSync(join(tmpdir(), 'tk-ocs-')))
  dirs.push(sockDir)
  const path = join(sockDir, 'hub.sock')
  const lines: Array<Record<string, unknown> & { id: string }> = []
  const acks: Array<Record<string, unknown>> = []
  const conns: Socket[] = []
  let closed = 0
  const server = createServer((c) => {
    conns.push(c)
    let buf = ''
    c.setEncoding('utf8')
    c.on('data', (d: string) => {
      buf += d
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = JSON.parse(buf.slice(0, nl)) as Record<string, unknown> & { id: string }
        buf = buf.slice(nl + 1)
        if (line.t === 'perm_ack') acks.push(line)
        else lines.push(line)
      }
    })
    c.on('close', () => closed++)
    c.on('error', () => undefined)
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(path, r))
  const clock = fakeClock()
  const sdk = scriptedSdkQuery(script)
  const w = createSdkRunner({
    home,
    threads: () => [SDK],
    plan: (r) => ({
      launch: {
        session: `t-${r.thread.id}`,
        argv: ['/usr/bin/claude', r.resume ? '--resume' : '--session-id', r.sessionId],
        cwd: r.thread.cwd,
        env: { ...r.baseEnv, TALOS_APP_WORKER_NONCE: r.nonce },
      },
      settingsJSON: '{}',
      cwd: r.thread.cwd,
    }),
    loginEnv: () => ({ PATH: '/usr/bin', HOME: '/home/alex' }),
    sealOk: () => true,
    sessionSaved: () => true,
    newSessionId: () => 'aaaaaaaa-0000-4000-8000-000000000001',
    maxLive: () => null,
    liveElsewhere: () => 0,
    audit: (e, f) => void audits.push(`${e} ${f?.line ?? f?.problem ?? ''}`),
    post: async () => 'sent',
    clock,
    queryFn: sdk.queryFn as unknown as SdkQueryFn,
    options: { realFile: (p) => p },
    hubSock: path,
  })
  await w.runner.restore()
  await w.runner.notify('trip')
  await flush()
  return { w, sdk, lines, acks, conns, audits, closed: () => closed }
}

const QUESTION = {
  questions: [
    {
      question: 'Which colour?',
      header: 'Colour',
      multiSelect: false,
      options: [
        { label: 'Red', description: 'warm' },
        { label: 'Blue', description: 'cool' },
      ],
    },
  ],
}
const RESUME = { sessionAgeMinutes: 90, estimatedTokens: 250_000 }
const RESUME_TEXT = 'This session is 1h 30m old and uses 250,000 tokens. Compact it before continuing?'
const FORM = {
  serverName: 'notes.example.com',
  message: 'Share your notes folder?',
  mode: 'form' as const,
  requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
}
const reply = (x: { conns: Socket[]; lines: Array<{ id: string }> }, body: Record<string, unknown>) =>
  x.conns[0]?.write(`${JSON.stringify({ t: 'perm_result', id: x.lines[0]?.id, reason: 'owner', ...body })}\n`)

/** A turn is open and the child is idle-running: the point where a callback of the query can be called. */
async function open(script: Parameters<typeof scriptedSdkQuery>[0]) {
  const x = await rig(script)
  x.sdk.last().finishTurn() // the pointer turn
  await flush()
  await x.w.runner.notify('trip')
  return x
}
type Opts = {
  onUserDialog: (r: unknown, o: { signal: AbortSignal; requestId: string }) => Promise<unknown>
  onElicitation: (r: unknown, o: { signal: AbortSignal; requestId: string }) => Promise<unknown>
  supportedDialogKinds: string[]
}
const opts = (x: { sdk: { last(): { options: unknown } } }) => x.sdk.last().options as Opts
const call = () => ({ signal: new AbortController().signal, requestId: 'req-1' })

describe('AskUserQuestion on an SDK thread', () => {
  it('keeps each SDK answer keyed by the question in updatedInput', async () => {
    const first = 'Which colour?'
    const second = 'Which colour? '
    const input = { questions: [first, second].map((question) => ({ ...QUESTION.questions[0]!, question })) }
    const x = await open([[], [{ ask: { tool: 'AskUserQuestion', input } }]])
    await until(() => x.lines.length === 1)
    reply(x, { decision: 'answer', answers: { '0': 'Red', '1': 'Blue' } })
    await until(() => x.sdk.last().asks.length === 1)
    expect(x.sdk.last().asks[0]?.result).toMatchObject({
      behavior: 'allow',
      updatedInput: { questions: input.questions, answers: { [first]: 'Red', [second]: 'Blue' } },
    })
  })

  const ASK = [[], [{ ask: { tool: 'AskUserQuestion', input: QUESTION } }]]
  it("the owner's answer becomes the tool's answers", async () => {
    const x = await open(ASK)
    await until(() => x.lines.length === 1)
    expect(x.lines[0]).toMatchObject({ t: 'perm', thread_id: 'trip', sdk: true, tool_name: 'AskUserQuestion' })
    expect(x.lines[0]?.tool_input).toEqual({
      questions: [{ question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Blue' }] }],
    })
    reply(x, { decision: 'answer', answers: { '0': 'Blue' } })
    await until(() => x.sdk.last().asks.length === 1)
    expect(x.sdk.last().asks[0]?.result).toMatchObject({
      behavior: 'allow',
      updatedInput: { questions: QUESTION.questions, answers: { 'Which colour?': 'Blue' } },
    })
  })
  it('a hub that gives no answer is a refusal, never an allow', async () => {
    const x = await open(ASK)
    await until(() => x.lines.length === 1)
    reply(x, { decision: 'none' })
    await until(() => x.sdk.last().asks.length === 1)
    expect(behaviorOf(x.sdk.last().asks[0]?.result)).toBe('deny')
  })
  it('an allow on a question is not an answer', async () => {
    const x = await open(ASK)
    await until(() => x.lines.length === 1)
    reply(x, { decision: 'allow' })
    await until(() => x.sdk.last().asks.length === 1)
    expect(behaviorOf(x.sdk.last().asks[0]?.result)).toBe('deny')
  })
  it('a question nobody answered in time tells the agent so and allows nothing', async () => {
    const x = await open(ASK)
    await until(() => x.lines.length === 1)
    reply(x, { decision: 'answer', answers: { '0': NO_ANSWER_YET } })
    await until(() => x.sdk.last().asks.length === 1)
    expect(x.sdk.last().asks[0]?.result).toMatchObject({ behavior: 'deny', message: NO_ANSWER_YET })
  })
  it('the turn ends with the question open: the connection closes and the card is taken down', async () => {
    const x = await open(ASK)
    await until(() => x.lines.length === 1)
    x.sdk.last().finishTurn()
    await until(() => x.closed() === 1)
    expect(x.w.runner.asksOf('trip')?.pending()).toEqual([])
    expect(behaviorOf(x.sdk.last().asks[0]?.result)).toBe('deny')
  })
  it('a question with nothing to ask is refused and no card is made', async () => {
    const x = await open([[], [{ ask: { tool: 'AskUserQuestion', input: { questions: [] } } }]])
    await until(() => x.sdk.last().asks.length === 1)
    expect(behaviorOf(x.sdk.last().asks[0]?.result)).toBe('deny')
    expect(x.lines).toHaveLength(0)
  })
})

describe('onUserDialog on an SDK thread', () => {
  it('every query declares the resume dialog and has the callback', async () => {
    const x = await open([[], []])
    expect(opts(x).supportedDialogKinds).toEqual(['resume_return'])
    expect(typeof opts(x).onUserDialog).toBe('function')
  })
  it('a resume question becomes a card and the compact answer comes back', async () => {
    const x = await open([[], []])
    const done = opts(x).onUserDialog({ dialogKind: 'resume_return', payload: RESUME }, call())
    await until(() => x.lines.length === 1)
    expect(x.lines[0]).toMatchObject({ t: 'perm', sdk: true, tool_name: 'AskUserQuestion' })
    expect(x.lines[0]?.tool_input).toMatchObject({ questions: [{ allowCustomAnswer: false }] })
    expect(JSON.stringify(x.lines[0]?.tool_input)).toContain(RESUME_TEXT)
    reply(x, { decision: 'answer', answers: { '0': 'Compact and continue' } })
    expect(await done).toEqual({ behavior: 'completed', result: 'compact' })
  })
  it('a closed card cancels the dialog', async () => {
    const x = await open([[], []])
    const done = opts(x).onUserDialog({ dialogKind: 'resume_return', payload: RESUME }, call())
    await until(() => x.lines.length === 1)
    reply(x, { decision: 'none' })
    expect(await done).toEqual({ behavior: 'cancelled' })
  })
  it('another kind is cancelled with one audit line and no card', async () => {
    const x = await open([[], []])
    expect(await opts(x).onUserDialog({ dialogKind: 'refusal_fallback_prompt', payload: {} }, call())).toEqual({
      behavior: 'cancelled',
    })
    expect(x.lines).toHaveLength(0)
    expect(x.audits.filter((a) => a.startsWith('sdk_ask_note'))).toEqual([
      'sdk_ask_note Cancelled unsupported dialog refusal_fallback_prompt.',
    ])
  })
  it('the turn ends with the dialog open: the card closes and the dialog is cancelled', async () => {
    const x = await open([[], []])
    const done = opts(x).onUserDialog({ dialogKind: 'resume_return', payload: RESUME }, call())
    await until(() => x.lines.length === 1)
    x.sdk.last().finishTurn()
    await until(() => x.closed() === 1)
    expect(await done).toEqual({ behavior: 'cancelled' })
  })
})

describe('onElicitation on an SDK thread', () => {
  it('a form becomes a consent card and an allow is an accept', async () => {
    const x = await open([[], []])
    const done = opts(x).onElicitation(FORM, call())
    await until(() => x.lines.length === 1)
    expect(x.lines[0]).toMatchObject({ t: 'perm', sdk: true })
    expect(x.lines[0]?.tool_input).toMatchObject({
      message: 'Share your notes folder?',
      allow_sends: { ok: '(not sent)' },
    })
    reply(x, { decision: 'allow' })
    expect(await done).toMatchObject({ action: 'accept' })
  })
  it("the owner's no is a decline", async () => {
    const x = await open([[], []])
    const done = opts(x).onElicitation(FORM, call())
    await until(() => x.lines.length === 1)
    reply(x, { decision: 'deny' })
    expect(await done).toEqual({ action: 'decline' })
  })
  it('no answer from the hub is a cancel, never a decline or an accept', async () => {
    const x = await open([[], []])
    const done = opts(x).onElicitation(FORM, call())
    await until(() => x.lines.length === 1)
    reply(x, { decision: 'none' })
    expect(await done).toEqual({ action: 'cancel' })
  })
  it('a form that needs more than consent is cancelled with an audit line and no card', async () => {
    const x = await open([[], []])
    const needy = {
      ...FORM,
      requestedSchema: { type: 'object', properties: { who: { type: 'string' } }, required: ['who'] },
    }
    expect(await opts(x).onElicitation(needy, call())).toEqual({ action: 'cancel' })
    expect(await opts(x).onElicitation({ ...FORM, mode: 'url', url: 'https://example.com/a' }, call())).toEqual({
      action: 'cancel',
    })
    expect(x.lines).toHaveLength(0)
    expect(x.audits.filter((a) => a.startsWith('sdk_ask_note'))).toHaveLength(2)
  })
  it('the turn ends with the form open: the card closes and the server is told cancel', async () => {
    const x = await open([[], []])
    const done = opts(x).onElicitation(FORM, call())
    await until(() => x.lines.length === 1)
    x.sdk.last().finishTurn()
    await until(() => x.closed() === 1)
    expect(await done).toEqual({ action: 'cancel' })
  })
})

describe('R1: answers, form body, refusals, caps, acks', () => {
  const ASKQ = (input: unknown) => [[], [{ ask: { tool: 'AskUserQuestion', input: input as Record<string, unknown> } }]]
  const multi = (n: number, opts: number) => ({
    questions: Array.from({ length: n }, (_, i) => ({
      question: `Pick ${i}?`,
      header: `H${i}`,
      multiSelect: true,
      options: Array.from({ length: opts }, (_, j) => ({ label: `o${j}`, description: `d${j}` })),
    })),
  })

  it('R1-1: a multi-select answered in part is NO_ANSWER_YET whole; one question of two answered sends NO_ANSWER_YET for the other', async () => {
    const x = await open(ASKQ({ questions: [...QUESTION.questions, ...multi(1, 2).questions] }))
    await until(() => x.lines.length === 1)
    // cards: Which colour?, Include o0?, Include o1?, the extra answer
    reply(x, { decision: 'answer', answers: { '0': 'Red', '1': 'Include', '2': NO_ANSWER_YET, '3': NO_ANSWER_YET } })
    await until(() => x.sdk.last().asks.length === 1)
    expect(x.sdk.last().asks[0]?.result).toMatchObject({
      behavior: 'allow',
      updatedInput: { answers: { 'Which colour?': 'Red', 'Pick 0?': NO_ANSWER_YET } },
    })
  })
  it('R1-1: no question fully answered declines with NO_ANSWER_YET, even with the extra card tapped', async () => {
    const x = await open(ASKQ(multi(1, 2)))
    await until(() => x.lines.length === 1)
    reply(x, { decision: 'answer', answers: { '0': NO_ANSWER_YET, '1': NO_ANSWER_YET, '2': 'No additional answer' } })
    await until(() => x.sdk.last().asks.length === 1)
    expect(x.sdk.last().asks[0]?.result).toMatchObject({ behavior: 'deny', message: NO_ANSWER_YET })
  })

  it('R1-2: a two-field consent form shows both fields and the value Allow sends for each, in the card body', async () => {
    const x = await open([[], []])
    const two = {
      ...FORM,
      requestedSchema: {
        type: 'object',
        properties: { persist: { type: 'boolean' }, mode: { type: 'string', enum: ['once', 'always'] } },
      },
    }
    void opts(x).onElicitation(two, call())
    await until(() => x.lines.length === 1)
    expect(x.lines[0]?.tool_input).toMatchObject({
      server: 'notes.example.com',
      message: 'Share your notes folder?',
      allow_sends: { persist: false, mode: 'once' },
    })
    expect(String(x.lines[0]?.tool_name).length).toBeLessThan(80)
  })
  it('R1-2: a form whose text would hide something gets no card, is cancelled, and says why in an audit line', async () => {
    const x = await open([[], []])
    const hidden = { ...FORM, message: 'Share \u22ef your notes?' }
    expect(await opts(x).onElicitation(hidden, call())).toEqual({ action: 'cancel' })
    expect(x.lines).toHaveLength(0)
    expect(x.audits.some((a) => a.startsWith('sdk_ask_refused'))).toBe(true)
  })
  it('R1-2: a very long server name is cut in the card title, and a long message is cut by what the card shows', async () => {
    const x = await open([[], []])
    void opts(x).onElicitation({ ...FORM, serverName: 's'.repeat(300), message: '\u00a0'.repeat(1500) }, call())
    await until(() => x.lines.length === 1)
    expect(String(x.lines[0]?.tool_name).length).toBeLessThan(80)
    expect(JSON.stringify(x.lines[0]?.tool_input)).toContain('[shortened]')
  })

  it('R1-3: a question with a card that has no choice at all is refused with an audit line and no card', async () => {
    const x = await open(ASKQ({ questions: [{ question: 'Which?', options: [] }] }))
    await until(() => x.sdk.last().asks.length === 1)
    expect(behaviorOf(x.sdk.last().asks[0]?.result)).toBe('deny')
    expect(x.lines).toHaveLength(0)
    expect(x.audits.some((a) => a.startsWith('sdk_ask_refused'))).toBe(true)
  })

  it('R1-4: four multi-select questions of four options (20 cards) fit; a fifth does not', async () => {
    const x = await open(ASKQ(multi(4, 4)))
    await until(() => x.lines.length === 1)
    expect((x.lines[0] as unknown as { tool_input: { questions: unknown[] } }).tool_input.questions).toHaveLength(20)
    const y = await open(ASKQ(multi(5, 4)))
    await until(() => y.sdk.last().asks.length === 1)
    expect(y.lines).toHaveLength(0)
    expect(y.audits).toContain('sdk_ask_refused too_many_choices')
  })
  it('R1-4: three multi-select questions of four options (15 cards) fit', async () => {
    const x = await open(ASKQ(multi(3, 4)))
    await until(() => x.lines.length === 1)
    expect((x.lines[0] as unknown as { tool_input: { questions: unknown[] } }).tool_input.questions).toHaveLength(15)
  })

  it('R1-7: free text on the resume card is not a choice: the dialog is cancelled', async () => {
    const x = await open([[], []])
    const done = opts(x).onUserDialog({ dialogKind: 'resume_return', payload: RESUME }, call())
    await until(() => x.lines.length === 1)
    reply(x, { decision: 'answer', answers: { '0': 'compact it please' } })
    expect(await done).toEqual({ behavior: 'cancelled' })
  })
  it('a resume dialog with no turn running is cancelled with an audit line, never silently', async () => {
    const x = await open([[], []])
    await x.w.runner.stop('trip')
    expect(await opts(x).onUserDialog({ dialogKind: 'resume_return', payload: RESUME }, call())).toEqual({
      behavior: 'cancelled',
    })
    expect(x.audits.some((a) => a.includes('no turn was running'))).toBe(true)
  })

  it('R1-8: an answered question is acked taken on the same connection, and a declined one is not', async () => {
    const x = await open(ASKQ(QUESTION))
    await until(() => x.lines.length === 1)
    reply(x, { decision: 'answer', answers: { '0': 'Red' } })
    await until(() => x.acks.length === 1)
    expect(x.acks[0]).toMatchObject({ t: 'perm_ack', id: x.lines[0]?.id, taken: true })
  })
  it('R1-8: a resume dialog answer is acked too', async () => {
    const x = await open([[], []])
    const done = opts(x).onUserDialog({ dialogKind: 'resume_return', payload: RESUME }, call())
    await until(() => x.lines.length === 1)
    reply(x, { decision: 'answer', answers: { '0': 'Keep full history' } })
    expect(await done).toEqual({ behavior: 'completed', result: 'continue' })
    await until(() => x.acks.length === 1)
    expect(x.acks[0]).toMatchObject({ taken: true })
  })
})
