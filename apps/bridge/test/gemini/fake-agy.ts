// A stand-in for Google's program: `--version`, `acp --login`, and an `acp` that talks as the real 1.6.4 was heard to. It is built into a program of
// its own (driver.test.ts), so it runs in the real lock. `play.json` in its own folder says how it behaves; what it was sent goes beside it.
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

type Json = Record<string, unknown>
export type Play = {
  turn: 'reply' | 'words' | 'waits' | 'asks'
  /** What it asks for, one after another. After a yes it runs the command, or opens the file itself as its file tools do. */
  asks?: Json[]
  /** Every prompt fails with this. */
  fails?: { code: number; message: string }
}
export type Heard = {
  id?: number
  method?: string
  params?: { sessionId?: string; modeId?: string; value?: string; prompt?: { text: string }[]; _meta?: Json }
  /** What an ask came to: the option, and what then could be read. */
  got?: [option: string, read: string]
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args[0] === '--version') {
    process.stdout.write('1.6.4\n')
    process.exit(0)
  }
  if (args[0] === '--settings') {
    process.stderr.write(readFileSync(args[1] as string, 'utf8')) // the real one names the first word it does not know
    process.exit(1)
  }
  const dir = args[args.indexOf('--gemini-dir') + 1] as string
  const token = join(dir, 'antigravity-cli', 'antigravity-oauth-token')
  const heard = (o: Heard) => appendFileSync(join(dir, 'heard.jsonl'), `${JSON.stringify(o)}\n`)
  if (args.includes('--login')) {
    const back = encodeURIComponent('https://antigravity.google/oauth-callback')
    const page = `https://accounts.google.com/o/oauth2/auth?redirect_uri=${back}&response_type=code&state=s1`
    process.stdout.write(`Open this link in a browser to log in with Google:\n\n  ${page}\n\nThen paste:\n`)
    process.stdin.on('data', (d) => {
      if (String(d).trim() !== '4/good') process.exit(1)
      writeFileSync(token, '{}')
      process.exit(0)
    })
  } else {
    const play = JSON.parse(readFileSync(join(dir, 'play.json'), 'utf8')) as Play
    const write = (m: Json) => void process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`)
    const sessionId = '0199aaaa-0000-7000-8000-000000000002'
    const update = (u: Json) => write({ method: 'session/update', params: { sessionId, update: u } })
    const words = (text: string) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
    let open: number[] = []
    let goOn: (() => void) | undefined
    const end = (stopReason: string) => {
      for (const id of open) write({ id, result: { stopReason } })
      open = []
    }
    const answers = new Map<unknown, (m: Json) => void>()
    let tools = (_: Json): Promise<Json> => Promise.resolve({})
    const startTools = async (s: { command: string; args: string[]; env: { name: string; value: string }[] }) => {
      const env = { ...process.env, ...Object.fromEntries(s.env.map((e) => [e.name, e.value])) }
      const p = spawn(s.command, s.args, { env, stdio: ['pipe', 'pipe', 'ignore'] })
      let rest = ''
      let calls = 0
      const wait = new Map<number, (m: Json) => void>()
      p.stdout.on('data', (b) => {
        const lines = (rest + b).split('\n')
        rest = lines.pop() ?? ''
        for (const l of lines) wait.get(JSON.parse(l).id)?.(JSON.parse(l).result ?? { isError: true })
      })
      tools = (m) =>
        new Promise((r) => {
          wait.set(++calls, r)
          p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: calls, ...m })}\n`)
        })
      const clientInfo = { name: 'fake', version: '1' }
      await tools({ method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo } })
      p.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
    }
    const tool = async (name: string, input: Json) => {
      const call = { toolCallId: name, name: `mcp_talos-app_${name}`, kind: 'other', rawInput: input }
      update({ sessionUpdate: 'tool_call', ...call, status: 'in_progress' })
      const r = await tools({ method: 'tools/call', params: { name, arguments: input } })
      update({ sessionUpdate: 'tool_call_update', ...call, status: r.isError ? 'failed' : 'completed' })
    }
    const options = ['allow_always', 'allow_once', 'reject_once'].map((kind) => ({ optionId: kind, kind }))
    const askAll = async () => {
      for (const [i, call] of (play.asks ?? []).entries()) {
        write({ id: `ask-${i}`, method: 'session/request_permission', params: { sessionId, toolCall: call, options } })
        const m = await new Promise<Json>((r) => answers.set(`ask-${i}`, r))
        const option = String((m.result as { outcome?: Json })?.outcome?.optionId)
        const { CommandLine, Path } = (call.rawInput ?? {}) as { CommandLine?: string; Path?: string }
        let read = ''
        if (option === 'allow_once' && CommandLine) read = spawnSync('/bin/sh', ['-c', CommandLine]).stdout.toString()
        else if (Path)
          try {
            read = readFileSync(Path, 'utf8') // whatever the answer was
          } catch {}
        heard({ got: [option, read.trim()] })
        if (option !== 'reject_once') continue
        end('cancelled') // as the real one: a no ends its turn
        await new Promise<void>((r) => {
          goOn = r
        })
        goOn = undefined
      }
    }
    const handle = async (m: Heard & { params?: { mcpServers?: unknown[] } }) => {
      if (!m.method) return answers.get(m.id)?.(m as Json)
      heard(m)
      const ok = (result: Json) => write({ id: m.id, result })
      const models = ['Neon', 'Helium'].map((n) => ({ value: `gemini-${n.toLowerCase()}`, name: `Gemini ${n}` }))
      const others = [{ value: 'claude-opus', name: 'Claude Opus' }]
      const configOptions = [{ id: 'model', currentValue: 'gemini-neon', options: [...models, ...others] }]
      if (m.method === 'initialize') ok({ protocolVersion: 1 })
      else if (m.method === 'session/new' || m.method === 'session/resume') {
        if (!existsSync(token)) write({ id: m.id, error: { code: -32000, message: 'Authentication required' } })
        else if (m.params?.sessionId && m.params.sessionId !== sessionId)
          write({ id: m.id, error: { code: -32002, message: 'x' } })
        else {
          if (play.turn === 'reply') await startTools(m.params?.mcpServers?.[0] as never)
          ok({ ...(m.params?.sessionId ? {} : { sessionId }), modes: { currentModeId: 'default' }, configOptions })
        }
      } else if (m.method === 'session/cancel') end('cancelled')
      else if (m.method === 'session/prompt') {
        if (play.fails) return write({ id: m.id, error: play.fails })
        open.push(m.id as number)
        if (goOn) return goOn()
        if (open.length > 1) {
          words('Both read.')
          return end('end_turn')
        }
        words('I am looking.')
        if (play.turn === 'waits') return
        await askAll()
        if (play.turn === 'reply') {
          await tool('read_inbound', {})
          await tool('reply', { thread_id: 'trip', text: 'Two files are here.' })
        }
        if (play.turn === 'words') words(' Two files are here.')
        end('end_turn')
      } else ok({})
    }
    let rest = ''
    process.stdin.on('data', (b) => {
      const lines = (rest + b).split('\n')
      rest = lines.pop() ?? ''
      for (const l of lines) void handle(JSON.parse(l))
    })
    process.stdin.on('end', () => process.exit(0))
  }
}
