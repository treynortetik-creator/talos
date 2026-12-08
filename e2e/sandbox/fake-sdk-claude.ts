// A stand-in for the `claude` program as @anthropic-ai/claude-agent-sdk drives it (`--input-format stream-json`), for a
// sandbox or a fresh VM with no Claude account. The readiness probe and SDK Main read it as a signed-in Max login. For each
// user turn it plays Main: it calls the talos-app tools the SDK carries over the control channel (read_inbound, then reply with
// `ack: <text>`, then read_inbound again with the batch id to acknowledge), and ends the turn with a result message. No model
// is called and nothing leaves this machine. (fake-claude.ts is the tmux/CLI one; this is the SDK one.)
//
//   <text>                reply `ack: <text>` (over 4,000 characters: the first 200 and the length)
//   !slow <ms> <text>     reply after a delay
//   !silent               no reply at all
//   !exit <code>          exit with that code
//
// Other invocations answer like a signed-in Claude: `--version`, `auth status [--json]`, `agents --json`.
// Needs only Node 24 or Bun; it imports nothing from the repo, so it can be copied alone into a VM (see fake-sdk-claude.sh).
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const argv = process.argv.slice(2)
const root = process.env.TALOS_SANDBOX_ROOT
if (!root) {
  console.error('fake sdk claude: TALOS_SANDBOX_ROOT is not set (this program only runs inside a Talos sandbox)')
  process.exit(2)
}
const logFile = join(root, 'fake-sdk-claude.log')
const log = (event: string, fields: Record<string, unknown> = {}) => {
  try {
    appendFileSync(
      logFile,
      `${JSON.stringify({ t: new Date().toISOString(), pid: process.pid, event, ...fields })}\n`,
      {
        mode: 0o600,
      },
    )
  } catch {
    // a log that cannot be written must not stop the agent
  }
}

const VERSION = '2.1.400'
const ACCOUNT = {
  subscriptionType: 'Claude Max',
  tokenSource: 'claude.ai',
  apiKeySource: 'none',
  apiProvider: 'firstParty',
}

if (argv[0] === '--version' || argv[0] === '-v') {
  console.log(`${VERSION} (Claude Code, Talos sandbox SDK stand-in)`)
  process.exit(0)
}
if (argv[0] === 'auth') {
  if (argv[1] === 'status') {
    console.log(
      JSON.stringify({
        loggedIn: true,
        authMethod: 'claude.ai',
        apiProvider: 'firstParty',
        subscriptionType: 'Claude Max',
      }),
    )
  }
  process.exit(0)
}
if (argv[0] === 'agents') {
  console.log('[]')
  process.exit(0)
}
if (argv[0] !== undefined && !argv[0].startsWith('-')) {
  console.error(`fake sdk claude: no "${argv[0]}" command here`)
  process.exit(2)
}
if (!argv.includes('stream-json')) {
  console.error('fake sdk claude: only the stream-json mode is played here')
  process.exit(2)
}

const flag = (name: string): string | undefined => {
  const eq = argv.find((a) => a.startsWith(`${name}=`))
  if (eq) return eq.slice(name.length + 1)
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
const sessionId = flag('--session-id') ?? flag('--resume') ?? '00000000-0000-4000-8000-000000000000'
const model = flag('--model') ?? 'standin'
const cwd = process.cwd()

type Json = Record<string, unknown>
const send = (m: Json) => process.stdout.write(`${JSON.stringify(m)}\n`)
let nextId = 1
const pending = new Map<string, (r: Json) => void>()
const uuid = () => `${'0'.repeat(8)}-0000-4000-8000-${String(nextId++).padStart(12, '0')}`

/** A control request to the SDK, answered by its control_response. */
function control(request: Json): Promise<Json> {
  const request_id = `standin_${nextId++}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(request_id)
      reject(new Error(`no answer to ${String(request.subtype)}`))
    }, 60_000)
    pending.set(request_id, (r) => {
      clearTimeout(timer)
      if (r.subtype === 'error') reject(new Error(String(r.error)))
      else resolve((r.response as Json | undefined) ?? {})
    })
    send({ type: 'control_request', request_id, request })
  })
}

let sdkServers: string[] = []
let rpcId = 1
let mcpReady = false
/** One JSON-RPC call to the SDK-type talos-app server, through the SDK's `mcp_message` control request. */
async function rpc(method: string, params: Json): Promise<Json> {
  const id = rpcId++
  const out = await control({
    subtype: 'mcp_message',
    server_name: 'talos-app',
    message: { jsonrpc: '2.0', id, method, params },
  })
  const res = out.mcp_response as Json | undefined
  if (!res || res.error) throw new Error(`${method}: ${JSON.stringify(res?.error ?? 'no response')}`)
  return (res.result as Json | undefined) ?? {}
}
async function callTool(name: string, args: Json): Promise<{ text: string; isError: boolean }> {
  if (!mcpReady) {
    await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'claude-code', version: VERSION },
    })
    await control({
      subtype: 'mcp_message',
      server_name: 'talos-app',
      message: { jsonrpc: '2.0', method: 'notifications/initialized' },
    })
    mcpReady = true
  }
  const r = await rpc('tools/call', { name, arguments: args })
  const content = (r.content as Array<{ type: string; text?: string }> | undefined) ?? []
  return { text: content.map((c) => c.text ?? '').join(' '), isError: r.isError === true }
}

const usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
let turns = 0
const say = (text: string) =>
  send({
    type: 'assistant',
    message: {
      id: `msg_${uuid()}`,
      type: 'message',
      role: 'assistant',
      model,
      content: [{ type: 'text', text }],
      stop_reason: null,
      usage,
    },
    parent_tool_use_id: null,
    session_id: sessionId,
    uuid: uuid(),
  })

type Inbound = { content?: string; meta?: Record<string, string> }
async function reply(thread: string, body: string) {
  const r = await callTool('reply', { thread_id: thread, text: body })
  log('reply', { thread, chars: body.length, error: r.isError ? r.text.slice(0, 300) : undefined })
}
async function answer(m: Inbound) {
  const body = m.content ?? ''
  const thread = m.meta?.thread_id ?? m.meta?.chat_id
  const kind = m.meta?.kind
  log('inbound', { kind, thread, chars: body.length })
  if (!thread || (kind !== undefined && kind !== 'text' && kind !== 'file')) return
  const [word = '', ...rest] = body.trim().split(/\s+/)
  if (word === '!silent') return
  if (word === '!exit') {
    const code = Number(rest[0] ?? '1')
    log('exit_on_request', { code })
    process.exit(Number.isInteger(code) && code >= 0 && code <= 255 ? code : 1)
  }
  if (word === '!slow') {
    await new Promise((r) => setTimeout(r, Math.min(Math.max(Number(rest[0]) || 0, 0), 600_000)))
    return reply(thread, `ack: ${rest.slice(1).join(' ')}`)
  }
  return reply(thread, body.length > 4000 ? `ack: ${body.slice(0, 200)}… (${body.length} characters)` : `ack: ${body}`)
}

/** What Main does on a pointer line: read the batch, answer each message, acknowledge, repeat until nothing is left. */
async function mainTurn() {
  let ack: string | undefined
  let answered = 0
  for (let round = 0; round < 20; round++) {
    const r = await callTool('read_inbound', ack ? { ack_batch: ack } : {})
    let got: { messages?: Inbound[]; batch_id?: string } = {}
    try {
      got = JSON.parse(r.text)
    } catch {
      log('read_inbound_unreadable', { error: r.text.slice(0, 200) })
    }
    const messages = got.messages ?? []
    if (messages.length === 0) break
    for (const m of messages) await answer(m)
    answered += messages.length
    ack = got.batch_id
    if (!ack) break
  }
  return answered
}

let queue: Promise<void> = Promise.resolve()
function onUser(text: string) {
  queue = queue.then(async () => {
    const started = Date.now()
    turns++
    log('turn', { n: turns, chars: text.length })
    let result = 'ok'
    let isError = false
    try {
      const n = await mainTurn()
      result = `${n} message${n === 1 ? '' : 's'} answered`
    } catch (e) {
      isError = true
      result = String((e as Error)?.message ?? e)
      log('turn_failed', { error: result })
    }
    say(result)
    send({
      type: 'result',
      subtype: isError ? 'error_during_execution' : 'success',
      is_error: isError,
      duration_ms: Date.now() - started,
      duration_api_ms: 0,
      num_turns: 1,
      result,
      stop_reason: 'end_turn',
      session_id: sessionId,
      total_cost_usd: 0,
      usage,
      modelUsage: {},
      permission_denials: [],
      uuid: uuid(),
    })
  })
}

const initResponse = {
  commands: [],
  agents: [],
  output_style: 'default',
  available_output_styles: ['default'],
  models: [],
  account: ACCOUNT,
  pid: process.pid,
}

function onControl(id: string, req: Json) {
  const ok = (response: Json = {}) =>
    send({ type: 'control_response', response: { subtype: 'success', request_id: id, response } })
  if (req.subtype === 'initialize') {
    sdkServers = Array.isArray(req.sdkMcpServers) ? (req.sdkMcpServers as string[]) : []
    log('initialize', { sdkServers })
    ok(initResponse)
    // what the real CLI prints once it is ready
    send({
      type: 'system',
      subtype: 'init',
      cwd,
      session_id: sessionId,
      tools: [],
      mcp_servers: sdkServers.map((name) => ({ name, status: 'connected' })),
      model,
      permissionMode: flag('--permission-mode') ?? 'default',
      slash_commands: [],
      apiKeySource: 'none',
      claude_code_version: VERSION,
      output_style: 'default',
      agents: [],
      skills: [],
      plugins: [],
      uuid: uuid(),
    })
    return
  }
  if (req.subtype === 'interrupt') log('interrupt')
  if (req.subtype === 'mcp_status') return ok({ mcpServers: sdkServers.map((name) => ({ name, status: 'connected' })) })
  ok()
}

const bye = (code: number) => {
  log('stop', { code })
  process.exit(code)
}
process.on('SIGTERM', () => bye(143))
process.on('SIGINT', () => bye(130))
process.on('SIGHUP', () => bye(129))

log('start', { session: sessionId, resume: argv.includes('--resume'), argv })
const lines = createInterface({ input: process.stdin })
lines.on('line', (line) => {
  if (!line.trim()) return
  let m: Json
  try {
    m = JSON.parse(line)
  } catch {
    log('unreadable_line', { chars: line.length })
    return
  }
  if (m.type === 'control_request') return onControl(String(m.request_id), (m.request as Json) ?? {})
  if (m.type === 'control_response') {
    const r = (m.response as Json) ?? {}
    return pending.get(String(r.request_id))?.(r)
  }
  if (m.type === 'user') {
    const c = (m.message as { content?: unknown } | undefined)?.content
    const text =
      typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b as { text?: string }).text ?? '').join('') : ''
    return onUser(text)
  }
})
// the SDK closing stdin is how a query ends
lines.on('close', () => bye(0))
