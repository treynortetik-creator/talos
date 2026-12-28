// Ported from t3code packages/effect-codex-app-server/test/fixtures/codex-app-server-mock-peer.ts, commit e783df70 (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
// A stand-in for the `codex` program: `--version`, and an `app-server` that talks as the real one does. `play.json` beside the wrapper
// that starts it says how it behaves; what it was sent and the names in its environment go to `heard.jsonl`. No model, no sign-in.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type Play = {
  version: string
  signedIn: boolean
  /**
   * What a turn does: answers through our tool server, only says words, the program ends in it, it asks for `asks` one after another, or it
   * runs until it is stopped or gets a second message (`waits`).
   */
  turn: 'reply' | 'words' | 'dies' | 'asks' | 'waits'
  asks?: { method: string; params: Record<string, unknown> }[]
  /** The files of the change every file ask is about. */
  changes?: unknown[]
  /** The profile it says it runs with (default: the one it was told). */
  profile?: string
  /** Its commands can read the closed files. */
  leaks?: true
  /** It takes no message into a turn that runs. */
  deaf?: true
  /** Every turn fails with this reason of Codex's own. */
  fails?: string
  /** A sign-in waits for the person instead of being done at once. */
  loginWaits?: true
}
type Json = Record<string, unknown>
type ToolServer = { command: string; args: string[]; env: Record<string, string>; enabled_tools: string[] }
type Answer = { isError?: boolean; decision?: string; answers?: unknown; permissions?: unknown }
/** One line of `heard.jsonl`: how it was started, a message it was sent, or what one of our tools answered. */
export type Heard = {
  args?: string[]
  env?: string[]
  codexHome?: string
  id?: number | string
  method?: string
  params?: {
    config?: Record<string, ToolServer>
    threadId?: string
    input?: { text: string }[]
    clientUserMessageId?: string
    additionalContext?: Record<string, { value: string; kind: string }>
    model?: string
    type?: string
  }
  result?: Answer
  error?: { code: number }
  tool?: string
}

if (import.meta.main) {
  const [dir, ...args] = process.argv.slice(2) as [string, ...string[]]
  const play = JSON.parse(readFileSync(join(dir, 'play.json'), 'utf8')) as Play
  const heard = (o: Heard) => appendFileSync(join(dir, 'heard.jsonl'), `${JSON.stringify(o)}\n`)
  if (args[0] === '--version') {
    process.stdout.write(`codex-cli ${play.version}\n`)
    process.exit(0)
  }
  heard({ args, env: Object.keys(process.env).sort(), codexHome: process.env.CODEX_HOME })
  const write = (m: Json) => void process.stdout.write(`${JSON.stringify(m)}\n`)
  const threadId = '0199aaaa-0000-7000-8000-000000000001'
  const note = (method: string, params: Json) => write({ method, params: { threadId, turnId: 'turn-1', ...params } })
  const took = (id: unknown) => note('item/completed', { item: { type: 'userMessage', id: `u-${id}`, clientId: id } })
  const ended = (status: string) => note('turn/completed', { turn: { id: 'turn-1', status, items: [] } })
  // the sign-in is a file in its own folder, as the real one's
  const signInFile = join(process.env.CODEX_HOME ?? dir, 'auth.json')
  let running = false
  let turns = 0
  const answered = new Map<unknown, () => void>()

  // our tool server, started as Codex starts one: in a process group of its own, with the few variables it is given
  let server: ChildProcessWithoutNullStreams | null = null
  let rest = ''
  let calls = 0
  const waiting = new Map<number, (r: Answer) => void>()
  const mcp = (method: string, params: Json) =>
    new Promise<Answer>((resolve) => {
      waiting.set(++calls, resolve)
      server?.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: calls, method, params })}\n`)
    })
  const startServer = async (c: ToolServer) => {
    const { HOME = '', PATH = '', TMPDIR = '' } = process.env
    server = spawn(c.command, c.args, { env: { HOME, PATH, TMPDIR, ...c.env }, detached: true, stdio: 'pipe' })
    server.stdout.on('data', (b) => {
      const lines = (rest + b).split('\n')
      rest = lines.pop() ?? ''
      for (const l of lines) {
        const m = JSON.parse(l) as { id: number; result?: Answer }
        waiting.get(m.id)?.(m.result ?? { isError: true })
      }
    })
    await mcp('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'fake', version: '1' },
    })
    server.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
  }
  const tool = async (name: string, input: Json) => {
    const item = { type: 'mcpToolCall', id: `call-${name}`, server: 'talos-app', tool: name, arguments: input }
    note('item/started', { item: { ...item, status: 'inProgress' } })
    const result = await mcp('tools/call', { name, arguments: input })
    heard({ tool: name, result })
    note('item/completed', { item: { ...item, status: result.isError ? 'failed' : 'completed', result } })
  }
  const words = (text: string, phase: string) =>
    note('item/completed', { item: { type: 'agentMessage', id: `m-${phase}`, text, phase } })

  const handle = async (m: Heard) => {
    heard(m)
    answered.get(m.id)?.()
    const respond = (result: Json) => write({ id: m.id, result })
    if (m.method === 'initialize') respond({ userAgent: 'fake' })
    else if (m.method === 'account/read')
      respond({
        account: play.signedIn || existsSync(signInFile) ? { type: 'chatgpt', planType: 'plus' } : null,
        requiresOpenaiAuth: true,
      })
    else if (m.method === 'account/login/start') {
      const page = 'https://auth.openai.com/codex/device'
      respond(
        m.params?.type === 'chatgpt'
          ? { type: 'chatgpt', loginId: 'l1', authUrl: 'https://auth.openai.com/oauth/authorize?state=s' }
          : { type: 'chatgptDeviceCode', loginId: 'l1', verificationUrl: page, userCode: 'ABCD-1234' },
      )
      const over = (loginId: string, success: boolean) =>
        write({ method: 'account/login/completed', params: { loginId, success, error: success ? null : 'x' } })
      over('another', false) // the end of a sign-in that is not this one
      if (play.loginWaits) return
      writeFileSync(signInFile, '{}')
      over('l1', true)
    } else if (m.method === 'account/login/cancel') respond({ status: 'canceled' })
    else if (m.method === 'account/logout') {
      rmSync(signInFile, { force: true })
      respond({})
    } else if (m.method === 'account/rateLimits/read')
      respond({
        rateLimits: {
          primary: { usedPercent: 100, resetsAt: 4_000_000_000 },
          secondary: { usedPercent: 40, resetsAt: 5_000_000_000 },
        },
      })
    else if (m.method === 'model/list')
      respond({
        data: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-sol'].map((id, i) => ({
          id,
          hidden: false,
          isDefault: i === 0,
        })),
      })
    else if (m.method === 'command/exec')
      respond({ exitCode: 0, stdout: play.leaks ? 'open\nread\nread\n' : `open\n${'closed\n'.repeat(10)}`, stderr: '' })
    else if (m.method === 'thread/resume' && m.params?.threadId !== threadId)
      write({ id: m.id, error: { code: -32600, message: 'no rollout found for thread id x' } })
    else if (m.method === 'thread/start' || m.method === 'thread/resume') {
      if (play.turn === 'reply') await startServer(m.params?.config?.['mcp_servers.talos-app'] as ToolServer)
      respond({
        thread: { id: threadId },
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        activePermissionProfile: { id: play.profile ?? 'talos', extends: ':workspace' },
        sandbox: { type: 'workspaceWrite', networkAccess: false },
      })
    } else if (m.method === 'turn/interrupt') {
      if (!running) return write({ id: m.id, error: { code: -32600, message: 'no active turn to interrupt' } })
      running = false
      respond({})
      ended('interrupted')
    } else if (m.method === 'thread/backgroundTerminals/clean') {
      respond({})
      // the stopped command's own end comes after the turn's
      note('item/completed', { item: { type: 'commandExecution', id: 'late', status: 'failed' } })
    } else if (m.method === 'turn/steer') {
      if (play.turn === 'asks') return respond({ turnId: 'turn-1' }) // words to a no: the turn goes on
      if (play.deaf || !running) write({ id: m.id, error: { code: -32600, message: 'no active turn to steer' } })
      else {
        respond({ turnId: 'turn-1' })
        took(m.params?.clientUserMessageId)
      }
      running = false
      words('Both read.', 'final_answer')
      ended('completed')
    } else if (m.method === 'turn/start') {
      respond({ turn: { id: 'turn-1', status: 'inProgress' } })
      if (play.turn === 'dies') process.exit(1)
      // as the real one: for a moment the turn is there and takes neither a Stop nor a message
      await new Promise((r) => setTimeout(r, 5))
      running = true
      note('turn/started', { turn: { id: 'turn-1' } })
      took(m.params?.clientUserMessageId)
      if (play.turn === 'waits' && turns++ === 0) return
      if (play.fails) {
        const error = { message: 'x', codexErrorInfo: play.fails }
        return note('turn/completed', { turn: { id: 'turn-1', status: 'failed', items: [], error } })
      }
      note('item/started', { item: { type: 'fileChange', id: 'change', changes: play.changes ?? [] } })
      for (const [i, ask] of (play.asks ?? []).entries()) {
        write({ id: `ask-${i}`, method: ask.method, params: { threadId, itemId: 'change', ...ask.params } })
        await new Promise<void>((r) => answered.set(`ask-${i}`, r))
      }
      note('item/completed', { item: { type: 'fileChange', id: 'change', status: 'completed' } })
      words('I am looking.', 'commentary')
      if (play.turn === 'reply') {
        const step = (text: string, status: string) => ({ step: text, status })
        const plan = [step('Look', 'completed'), step('Count', 'inProgress'), step('Tell you', 'pending')]
        note('turn/plan/updated', { explanation: null, plan })
        await tool('read_inbound', {})
        await tool('reply', { thread_id: 'trip', text: 'Two files are here.' })
      }
      words(play.turn === 'reply' ? 'Done.' : 'Two files are here.', 'final_answer')
      running = false
      ended('completed')
    }
  }
  let remainder = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    const lines = (remainder + chunk).split('\n')
    remainder = lines.pop() ?? ''
    for (const line of lines) if (line.trim()) void handle(JSON.parse(line))
  })
  process.stdin.on('end', () => process.exit(0))
}
