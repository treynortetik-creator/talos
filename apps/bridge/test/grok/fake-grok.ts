// A stand-in for xAI's program: `--version`, `agent-host warm`, `login`, `logout`, and an `agent --no-leader stdio` that talks as the real 2.0.25 was
// heard to (and as t3code's recording of 1.0.41 has the asking, which nothing here is copied from). Built into a program of its own
// (driver.test.ts), so it runs in the real lock; a copy of it is the service's `node`. `play.json` in its own folder says how it behaves.
import { spawnSync } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

type Json = Record<string, unknown>
export type Play = {
  /** What it does in its first turn, one after another. `unasked`: it acts without asking, after so many ms. */
  calls?: { tool: Json; kind?: string; unasked?: number }[]
  /** Every prompt fails with this. */
  fails?: Json
  login?: 'good' | 'elsewhere'
}
export type Heard = {
  id?: number
  method?: string
  params?: { methodId?: string; prompt?: { text: string }[]; _meta?: Json }
  /** What an ask came to: the option, and what then could be read. */
  got?: [option: string, read: string]
}
/** The name of the service's folder: a checksum. */
export const SERVICE = 'ab'.repeat(32)

if (import.meta.main) {
  const args = process.argv.slice(2)
  const own = process.env.GROK_HOME ?? ''
  const token = join(own, 'auth.json')
  if (args[0] === '--version') process.stdout.write('grok 2.0.25 (stand-in) [unified]\n')
  else if (args[0] === '-e') {
    const run = new Function('require', 'process', args[1] as string)
    run((n: string) => import.meta.require(n), { argv: ['node', ...args.slice(2)] })
  } else if (args[0] === 'agent-host') {
    const bin = join(process.env.GROK_AGENT_HOST_RUNTIME_DIR ?? '', SERVICE, 'node', 'bin')
    mkdirSync(bin, { recursive: true })
    copyFileSync(process.execPath, join(bin, 'node'))
  } else if (args[0] === 'logout') appendFileSync(join(own, 'heard.jsonl'), '{"method":"logout"}\n')
  else {
    const play = JSON.parse(readFileSync(join(own, 'play.json'), 'utf8')) as Play
    const heard = (o: Heard) => appendFileSync(join(own, 'heard.jsonl'), `${JSON.stringify(o)}\n`)
    if (args[0] === 'login') {
      const surface = play.login === 'elsewhere' ? 'other' : 'grok-build'
      const to = encodeURIComponent(`/loginDeepControl?challenge=c&uuid=u&mode=login&surface=${surface}`)
      const page = `https://cursor.com/api/auth/login?redirect_uri=${to}&force_authkit=1`
      process.stderr.write(
        `Open this URL in a browser to sign in:\n\n  ${page}\n\nWaiting for the sign-in to finish...\n`,
      )
      const look = setInterval(() => {
        if (!existsSync(join(own, 'page-done'))) return
        clearInterval(look)
        writeFileSync(token, '{}')
        process.exit(0)
      }, 20)
    } else {
      const write = (m: Json) => void process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`)
      const sessionId = '0199aaaa-0000-7000-8000-000000000003'
      const update = (u: Json) => write({ method: 'session/update', params: { sessionId, update: u } })
      const options = ['allow_always', 'allow_once', 'reject_once'].map((kind) => ({ optionId: `o-${kind}`, kind }))
      const answers = new Map<unknown, (m: Json) => void>()
      let turns = 0
      const act = (rawInput: Json): string => {
        const { command, target_file, file_path } = rawInput as Record<string, string | undefined>
        if (command) return spawnSync('/bin/zsh', ['-fc', command]).stdout.toString()
        try {
          return readFileSync(resolve(target_file ?? file_path ?? ''), 'utf8')
        } catch {
          return ''
        }
      }
      const handle = async (m: Heard & Json) => {
        if (!m.method) return answers.get(m.id)?.(m)
        heard(m)
        const ok = (result: Json) => write({ id: m.id, result })
        const models = ['grok-a', 'claude-x'].map((value) => ({ value, name: value.replace('grok-a', 'Grok A') }))
        const configOptions = [{ id: 'model', currentValue: 'grok-a', options: models }]
        if (m.method === 'initialize')
          return ok({
            protocolVersion: 1,
            authMethods: existsSync(token) ? [{ id: 'cached_token' }] : [{ id: 'grok.com' }],
          })
        if (m.method === 'session/new' && !existsSync(token))
          return write({ id: m.id, error: { code: -32000, message: 'Authentication required' } })
        if (m.method === 'session/resume')
          return write({
            id: m.id,
            error: { code: -32603, message: 'Path not found.', data: { code: 'FS_NOT_FOUND' } },
          })
        if (m.method === 'session/new') return ok({ sessionId, modes: { currentModeId: 'default' }, configOptions })
        if (m.method !== 'session/prompt') return ok({})
        if (play.fails) return write({ id: m.id, error: { code: -32603, message: 'Internal error', data: play.fails } })
        for (const [i, { tool: rawInput, kind, unasked }] of (turns++ === 0 ? (play.calls ?? []) : []).entries()) {
          const call = { toolCallId: `call_${i}`, kind, rawInput }
          update({ sessionUpdate: 'tool_call', ...call })
          if (unasked) {
            update({ sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: 'in_progress' }) // as the real one: no kind
            await new Promise((r) => setTimeout(r, unasked))
            act(rawInput) // too late: it was ended
            continue
          }
          write({
            id: `ask-${i}`,
            method: 'session/request_permission',
            params: { sessionId, toolCall: call, options },
          })
          const said = await new Promise<Json>((r) => answers.set(`ask-${i}`, r))
          const option = String((said.result as { outcome?: Json })?.outcome?.optionId)
          const yes = option === 'o-allow_once'
          // a file is opened whatever the answer was
          heard({ got: [option.slice(2), yes || !rawInput.command ? act(rawInput).trim() : ''] })
          update({ sessionUpdate: 'tool_call_update', ...call, status: yes ? 'completed' : 'failed' })
        }
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All done.' } })
        ok({ stopReason: 'end_turn' })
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
}
