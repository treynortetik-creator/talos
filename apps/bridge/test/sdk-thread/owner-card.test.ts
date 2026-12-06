// The owner's card for an SDK ask (owner-card.ts), against a stand-in hub on a real unix socket: what the sink sends, what each answer
// does to the SDK's result, and that nothing is allowed without the hub's `allow`.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { askCanUseTool, expectAllow, expectDeny, startCanUseTool } from '@talos-app/testkit'
import { createToolAsks, type ToolAsks } from '../../src/sdk-thread/can-use-tool.ts'
import { createOwnerCardSink } from '../../src/sdk-thread/owner-card.ts'

type Line = Record<string, unknown> & { id: string }
const dirs: string[] = []
const servers: Server[] = []
afterEach(() => {
  for (const s of servers.splice(0)) s.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const until = async (f: () => boolean) => {
  for (let i = 0; i < 400 && !f(); i++) await new Promise((r) => setTimeout(r, 5))
  expect(f()).toBe(true)
}

/** A hub that records each line and each close, and answers only when the test says. */
async function hub() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tk-oc-')))
  dirs.push(dir)
  const path = join(dir, 'hub.sock')
  const lines: Line[] = []
  const conns: Socket[] = []
  const acks: Line[] = []
  let closed = 0
  const server = createServer((c) => {
    conns.push(c)
    let buf = ''
    c.setEncoding('utf8')
    c.on('data', (d: string) => {
      buf += d
      const nl = buf.indexOf('\n')
      if (nl >= 0 && lines.length === conns.indexOf(c)) lines.push(JSON.parse(buf.slice(0, nl)) as Line)
      // anything after the first line: the sink's `perm_ack`
      const rest = buf.slice(nl + 1)
      if (nl >= 0 && rest.includes('\n')) acks.push(JSON.parse(rest.slice(0, rest.indexOf('\n'))) as Line)
    })
    c.on('close', () => {
      closed++
    })
    c.on('error', () => undefined)
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(path, r))
  const reply = (i: number, r: Record<string, unknown>) => {
    const l = lines[i] as Line
    conns[i]?.write(`${JSON.stringify({ t: 'perm_result', id: l.id, reason: 'x', ...r })}\n`)
  }
  return { path, lines, conns, acks, reply, closed: () => closed }
}

const NONCE = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
const RULE = {
  type: 'addRules',
  rules: [{ toolName: 'Bash', ruleContent: 'git status' }],
  behavior: 'allow',
  destination: 'localSettings',
}

async function rig(o: { nonce?: string | null; hubPath?: string; mode?: string; takes?: boolean } = {}) {
  const h = await hub()
  const traced: Array<Record<string, unknown>> = []
  const audits: string[] = []
  let asks: ToolAsks | null = null
  const sink = createOwnerCardSink({
    sockPath: o.hubPath ?? h.path,
    nonce: () => (o.nonce === undefined ? NONCE : o.nonce),
    asks: () => (o.takes === false ? { answer: () => false } : asks),
    trace: { approval: (_t, a) => void traced.push(a) },
    audit: (e) => void audits.push(e),
  })
  asks = createToolAsks(sink, 'trip', () => true, {
    cwd: () => '/home/alex/proj',
    userHome: '/home/alex',
    ...(o.mode ? { mode: () => o.mode } : {}),
  })
  const canUseTool = asks.canUseTool as unknown as Parameters<typeof askCanUseTool>[0]
  return { h, asks, canUseTool, traced, audits }
}

describe('an SDK ask becomes the owner card', () => {
  it('sends one perm line with the proof, the call, the updates in words and the offer of the session rule', async () => {
    const x = await rig()
    const p = startCanUseTool(x.canUseTool, 'Bash', { command: 'git status' }, { suggestions: [RULE] })
    await until(() => x.h.lines.length === 1)
    const l = x.h.lines[0] as Line
    expect(l).toMatchObject({
      t: 'perm',
      thread_id: 'trip',
      cwd: '/home/alex/proj',
      nonce: NONCE,
      sdk: true,
      tool_name: 'Bash',
      tool_input: { command: 'git status' },
      suggest: { rules: [{ tool: 'Bash', content: 'git status' }] },
    })
    expect(String(l.note)).toContain('Allow Bash(git status) for this session')
    expect(String(l.note)).toContain('A shell command rule is added.')
    expect(x.traced[0]).toMatchObject({ requestId: 'toolu_1', tool: 'Bash', state: 'pending' })
    p.abort()
    await p.answer
  })

  it('"allow once": the SDK gets an allow with no standing update', async () => {
    const x = await rig()
    const p = startCanUseTool(x.canUseTool, 'Bash', { command: 'git status' }, { suggestions: [RULE] })
    await until(() => x.h.lines.length === 1)
    x.h.reply(0, { decision: 'allow' })
    const a = (await p.answer) as { updatedPermissions?: unknown }
    expectAllow(a, { command: 'git status' })
    expect(a.updatedPermissions).toBeUndefined()
    expect(x.traced.at(-1)).toMatchObject({ state: 'accept' })
  })

  it('"for the session": the SDK gets exactly the updates the ask showed, as session rules', async () => {
    const x = await rig()
    const p = startCanUseTool(x.canUseTool, 'Bash', { command: 'git status' }, { suggestions: [RULE] })
    await until(() => x.h.lines.length === 1)
    x.h.reply(0, { decision: 'allow', session: true, session_hash: 'sha256:x' })
    const a = (await p.answer) as { updatedPermissions?: unknown }
    expectAllow(a)
    expect(a.updatedPermissions).toEqual([{ ...RULE, destination: 'session' }])
    expect(x.traced.at(-1)).toMatchObject({ state: 'acceptForSession' })
  })

  it('"deny": the SDK gets a deny with the owner\'s words', async () => {
    const x = await rig()
    const p = startCanUseTool(x.canUseTool, 'Bash', { command: 'rm x' })
    await until(() => x.h.lines.length === 1)
    x.h.reply(0, { decision: 'deny', note: 'not that one' })
    expectDeny(await p.answer, { message: 'not that one' })
    expect(x.traced.at(-1)).toMatchObject({ state: 'decline' })
  })

  it('preserves the hub refusal when there is no owner note', async () => {
    const x = await rig()
    const p = startCanUseTool(x.canUseTool, 'Write', { file_path: '.claude/agents/helper.md' })
    await until(() => x.h.lines.length === 1)
    x.h.reply(0, { decision: 'deny', reason: 'Please make smaller edits.' })
    expectDeny(await p.answer, { message: 'Please make smaller edits.' })
    expect(x.traced.at(-1)?.reason).toBe('Please make smaller edits.')
  })

  it('a session reply on a card that offered no session rule is a plain allow once', async () => {
    const x = await rig()
    // no rule content: only the whole tool could be added, so no third choice is sent
    const p = startCanUseTool(x.canUseTool, 'Bash', { command: 'ls' })
    await until(() => x.h.lines.length === 1)
    expect('suggest' in (x.h.lines[0] as Line)).toBe(false)
    expect(String((x.h.lines[0] as Line).note)).toContain('This can only be allowed once.')
    x.h.reply(0, { decision: 'allow', session: true, session_hash: 'sha256:x' })
    const a = (await p.answer) as { updatedPermissions?: unknown }
    expectAllow(a)
    expect(a.updatedPermissions).toBeUndefined()
  })

  it('a change of mode or a folder is shown in words with its caution, and has no session choice', async () => {
    const x = await rig()
    const p = startCanUseTool(
      x.canUseTool,
      'Edit',
      { file_path: '/home/alex/proj/a.ts' },
      { suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] },
    )
    await until(() => x.h.lines.length === 1)
    const l = x.h.lines[0] as Line
    expect('suggest' in l).toBe(false)
    expect(String(l.note)).toContain('Switch to acceptEdits mode')
    expect(String(l.note)).toContain('This changes the permission mode to acceptEdits.') // the ask's own warning line
    p.abort()
    await p.answer
  })
})

describe('nothing is allowed without the owner', () => {
  it.each([
    ['the hub says none', { decision: 'none', reason: 'relay_off' }],
    ['the hub says answer', { decision: 'answer' }],
    ['an unknown word', { decision: 'maybe' }],
  ])('%s: the SDK gets a deny', async (_n, reply) => {
    const x = await rig()
    const p = startCanUseTool(x.canUseTool, 'Bash', { command: 'ls' })
    await until(() => x.h.lines.length === 1)
    x.h.reply(0, reply)
    expectDeny(await p.answer, { message: 'was not allowed' })
  })

  it('the hub closes with no answer: a deny', async () => {
    const x = await rig()
    const p = startCanUseTool(x.canUseTool, 'Bash', { command: 'ls' })
    await until(() => x.h.lines.length === 1)
    x.h.conns[0]?.destroy()
    expectDeny(await p.answer, { message: 'was not allowed' })
  })

  it('a garbled answer: a deny', async () => {
    const x = await rig()
    const p = startCanUseTool(x.canUseTool, 'Bash', { command: 'ls' })
    await until(() => x.h.lines.length === 1)
    x.h.conns[0]?.write('{"t":"perm_result"}\n')
    expectDeny(await p.answer)
  })

  it('no hub socket: a deny at once', async () => {
    const x = await rig({ hubPath: '/nonexistent/talos-hub.sock' })
    expectDeny(await askCanUseTool(x.canUseTool, 'Bash', { command: 'ls' }), { message: 'was not allowed' })
  })

  it('no nonce on file for the thread: a deny, and no line is sent', async () => {
    const x = await rig({ nonce: null })
    expectDeny(await askCanUseTool(x.canUseTool, 'Bash', { command: 'ls' }), { message: 'was not allowed' })
    expect(x.h.lines).toHaveLength(0)
  })

  it('a late allow for an ask that was asked again never lands on the new ask', async () => {
    const x = await rig()
    const first = startCanUseTool(x.canUseTool, 'Bash', { command: 'ls' })
    await until(() => x.h.lines.length === 1)
    const second = startCanUseTool(x.canUseTool, 'Bash', { command: 'ls' })
    await until(() => x.h.lines.length === 2)
    expectDeny(await first.answer, { message: 'User cancelled tool execution.' })
    x.h.reply(0, { decision: 'allow' }) // the first card's tap, after its ask ended
    await new Promise((r) => setTimeout(r, 30))
    let settled = false
    void second.answer.then(() => {
      settled = true
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(settled).toBe(false)
    expect(x.asks.pending()).toEqual(['toolu_1'])
    x.h.reply(1, { decision: 'allow' })
    expectAllow(await second.answer)
  })

  it('an answer with the wrong nonce is refused by the ask', async () => {
    const x = await rig()
    const p = startCanUseTool(x.canUseTool, 'Bash', { command: 'ls' })
    await until(() => x.h.lines.length === 1)
    expect(x.asks.answer('toolu_1', 'not-the-nonce', 'accept')).toBe(false)
    expect(x.asks.pending()).toEqual(['toolu_1'])
    p.abort()
    await p.answer
  })
})

describe('an ask that ends takes its card down', () => {
  it('the SDK aborts the call: the connection is closed, the trace says cancelled', async () => {
    const x = await rig()
    const p = startCanUseTool(x.canUseTool, 'Bash', { command: 'ls' })
    await until(() => x.h.lines.length === 1)
    p.abort()
    expectDeny(await p.answer, { message: 'User cancelled tool execution.' })
    await until(() => x.h.closed() === 1)
    expect(x.traced.at(-1)).toMatchObject({ state: 'cancel' })
    expect(x.audits).not.toContain('sdk_ask_answer_stale')
  })

  it('the turn ends with a card open: every card is taken down', async () => {
    const x = await rig()
    const a = startCanUseTool(x.canUseTool, 'Bash', { command: 'ls' }, { toolUseID: 't1' })
    const b = startCanUseTool(x.canUseTool, 'Write', { file_path: '/home/alex/proj/a' }, { toolUseID: 't2' })
    await until(() => x.h.lines.length === 2)
    expect(x.asks.withdrawAll()).toBe(2)
    expectDeny(await a.answer, { message: 'User cancelled tool execution.' })
    expectDeny(await b.answer, { message: 'User cancelled tool execution.' })
    await until(() => x.h.closed() === 2)
    expect(x.traced.filter((t) => t.state === 'cancel')).toHaveLength(2)
  })

  it('an answered ask closes its own connection, and a later withdraw does nothing', async () => {
    const x = await rig()
    const p = startCanUseTool(x.canUseTool, 'Bash', { command: 'ls' })
    await until(() => x.h.lines.length === 1)
    x.h.reply(0, { decision: 'allow' })
    expectAllow(await p.answer)
    await until(() => x.h.closed() === 1)
    expect(x.asks.withdrawAll()).toBe(0)
  })
})

describe('the ack the sink sends after an allow', () => {
  it('the ask took the answer: taken true, on the same connection', async () => {
    const x = await rig()
    const p = startCanUseTool(x.canUseTool, 'Bash', { command: 'ls' })
    await until(() => x.h.lines.length === 1)
    x.h.reply(0, { decision: 'allow' })
    expectAllow(await p.answer)
    await until(() => x.h.acks.length === 1)
    expect(x.h.acks[0]).toMatchObject({ t: 'perm_ack', id: (x.h.lines[0] as Line).id, taken: true })
  })

  it('the ask no longer waits (the answer is refused): taken false', async () => {
    const x = await rig({ takes: false })
    const p = startCanUseTool(x.canUseTool, 'Bash', { command: 'ls' })
    await until(() => x.h.lines.length === 1)
    x.h.reply(0, { decision: 'allow' })
    await until(() => x.h.acks.length === 1)
    expect(x.h.acks[0]).toMatchObject({ t: 'perm_ack', taken: false })
    expect(x.audits).toContain('sdk_ask_answer_stale')
    p.abort()
  })

  it('a deny sends no ack', async () => {
    const x = await rig()
    const p = startCanUseTool(x.canUseTool, 'Bash', { command: 'ls' })
    await until(() => x.h.lines.length === 1)
    x.h.reply(0, { decision: 'deny' })
    await p.answer
    await until(() => x.h.closed() === 1)
    expect(x.h.acks).toHaveLength(0)
  })
})

describe('the note on the card', () => {
  const longRules = Array.from({ length: 10 }, (_, i) => ({
    type: 'addRules',
    rules: [{ toolName: 'Bash', ruleContent: `${'x'.repeat(480)}${i}` }],
    behavior: 'allow',
    destination: 'localSettings',
  }))

  it("the cautions and the changes come first, the reason last with a cap of its own, the whole under the hub's limit", async () => {
    const x = await rig({ mode: 'bypassPermissions' })
    const reason = `Because ${'é'.repeat(2_000)}`
    const call = x.canUseTool(
      'Bash',
      { command: 'git status' },
      {
        signal: new AbortController().signal,
        toolUseID: 'toolu_1',
        suggestions: [RULE],
        decisionReason: reason,
      },
    )
    await until(() => x.h.lines.length === 1)
    const note = String((x.h.lines[0] as Line).note)
    expect(note.length).toBeLessThanOrEqual(4000)
    expect(note.indexOf('A shell command rule is added.')).toBeLessThan(note.indexOf('Allowing it for the session'))
    expect(note.indexOf('Allowing it for the session')).toBeLessThan(note.indexOf('Why it asked'))
    expect(note.slice(note.indexOf('Why it asked')).length).toBeLessThanOrEqual(400)
    x.asks.withdrawAll()
    await call
  })

  it('a reason cut inside a surrogate pair is cut before it, never in it', async () => {
    const x = await rig()
    const call = x.canUseTool(
      'Bash',
      { command: 'ls' },
      {
        signal: new AbortController().signal,
        toolUseID: 'toolu_1',
        decisionReason: `${'a'.repeat(380)}${'😀'.repeat(50)}`,
      },
    )
    await until(() => x.h.lines.length === 1)
    expect(/\p{Surrogate}/u.test(String((x.h.lines[0] as Line).note))).toBe(false)
    x.asks.withdrawAll()
    await call
  })

  it('warnings and changes that cannot be shown whole: no session choice, allowed once, said first', async () => {
    const x = await rig()
    const call = x.canUseTool(
      'Bash',
      { command: 'ls' },
      {
        signal: new AbortController().signal,
        toolUseID: 'toolu_1',
        suggestions: longRules,
      },
    )
    await until(() => x.h.lines.length === 1)
    const l = x.h.lines[0] as Line
    expect('suggest' in l).toBe(false)
    expect(String(l.note).startsWith('This can only be allowed once.')).toBe(true)
    expect(String(l.note).length).toBeLessThanOrEqual(4000)
    x.asks.withdrawAll()
    await call
  })

  it('the SDK asked not to open on approve: the caution comes first, default_to_no goes with the line, no session choice', async () => {
    const x = await rig()
    const call = x.canUseTool(
      'Bash',
      { command: 'git status' },
      {
        signal: new AbortController().signal,
        toolUseID: 'toolu_1',
        suggestions: [RULE],
        defaultToNo: true,
      },
    )
    await until(() => x.h.lines.length === 1)
    const l = x.h.lines[0] as Line
    expect(l.default_to_no).toBe(true)
    expect('suggest' in l).toBe(false)
    expect(String(l.note).startsWith('Claude Code asks you to look closely')).toBe(true)
    x.asks.withdrawAll()
    await call
  })

  it("an ask the SDK matched to the owner's own rule says so, under full access", async () => {
    const x = await rig({ mode: 'bypassPermissions' })
    const call = x.canUseTool(
      'Bash',
      { command: 'ls' },
      {
        signal: new AbortController().signal,
        toolUseID: 'toolu_1',
        matchedAskRule: { source: 'userSettings', toolName: 'Bash' },
      },
    )
    await until(() => x.h.lines.length === 1)
    expect(String((x.h.lines[0] as Line).note)).toContain('One of your own "ask first" rules stopped this call.')
    x.asks.withdrawAll()
    await call
  })
})
