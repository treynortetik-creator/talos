import { afterEach, beforeEach, expect, it, setDefaultTimeout } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { bridgeChildEnv, fakeProgram, t } from '@talos-app/testkit'
import { CHATGPT_LINES } from '../../src/chatgpt/driver.ts'
import type { SaidAgent } from '../../src/other-agents/agents.ts'
import { notSignedInLine } from '../../src/other-agents/whose.ts'
import type { ToolAsk } from '../../src/sdk-thread/can-use-tool.ts'
import { stoppedLine } from '../../src/sdk-thread/owner-stop.ts'
import type { SdkThreadPort } from '../../src/sdk-thread/port.ts'
import { SdkThreadRunner } from '../../src/sdk-thread/runner.ts'
import { fileSdkStore } from '../../src/sdk-thread/store.ts'
import { callTool } from '../../src/tools/index.ts'
import { newNonce, writeNonce } from '../../src/worker-lifecycle/index.ts'
import { type Harness, startHarness, tempHome, waitFor } from '../helpers.ts'
import { hostPart } from '../sdk-thread/host-part.ts'
import { THREAD } from '../sdk-thread/rig.ts'
import type { Heard, Play } from './fake-app-server.ts'

setDefaultTimeout(t(100_000))
const GOOD: Play = { version: '0.179.0', signedIn: true, turn: 'words' }
let runner: SdkThreadRunner | undefined
let h: Harness | undefined
let home = ''
let bin = ''
let claude = 0
let posts: string[] = []
let work = ''
let cards: ToolAsk[] = []
let said: SaidAgent = 'chatgpt'

beforeEach(() => {
  home = realpathSync(tempHome())
  bin = join(home, 'bin')
  mkdirSync(bin)
  claude = 0
  posts = []
  cards = []
  said = 'chatgpt'
  work = realpathSync(tempHome())
})
afterEach(async () => {
  await runner?.stop('trip')
  await h?.stop()
  runner = h = undefined
})

const heard = (): Heard[] =>
  readFileSync(join(bin, 'heard.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))

/** The runner of one thread, with the fake Codex on its PATH (none without `play`). */
function start(play: Play | null, more: Partial<SdkThreadPort> = {}): SdkThreadRunner {
  if (play) {
    writeFileSync(join(bin, 'play.json'), JSON.stringify(play))
    const fake = join(import.meta.dir, 'fake-app-server.ts')
    fakeProgram(join(bin, 'codex'), `#!/bin/sh\nexec '${process.execPath}' '${fake}' '${bin}' "$@"\n`)
  }
  const server = join(import.meta.dir, '..', '..', 'src', 'server.ts')
  const argv = [process.execPath, '--no-env-file', server]
  const { env } = bridgeChildEnv(argv, { HOME: home, TALOS_APP_HOME: home, TALOS_TEST_ROOT: home })
  const tools = { command: argv[0], args: argv.slice(1), env }
  writeFileSync(join(home, 'mcp.json'), JSON.stringify({ mcpServers: { 'talos-app': tools } }))
  const thread = { ...THREAD, cwd: work, runtime: 'sdk' as const }
  const port: SdkThreadPort = {
    ...hostPart(home),
    clock: {
      now: () => Date.now(),
      setTimeout: (f, ms) => setTimeout(f, ms),
      clearTimeout: (x) => clearTimeout(x as never),
    },
    queryFn: () => {
      claude++
      throw new Error('Claude was started')
    },
    threads: () => [thread],
    runtime: () => 'sdk',
    agentOf: () => said,
    plan: (r) => ({
      launch: {
        session: 't-trip',
        argv: ['/usr/bin/claude', `--mcp-config=${home}/mcp.json`, '--append-system-prompt=You are Trip.'],
        cwd: work,
        env: {
          ...r.baseEnv,
          TALOS_APP_HOME: home,
          TALOS_APP_WORKER_THREAD: 'trip',
          TALOS_APP_WORKER_NONCE: r.nonce,
          TALOS_SESSION_ROLE: 'worker',
        },
      },
      settingsJSON: '{}',
      cwd: work,
    }),
    loginEnv: () => ({ PATH: `${bin}:/usr/bin:/bin`, HOME: home, OPENAI_API_KEY: 'sk-fake', OPENAI_BASE_URL: 'x' }),
    sessionSaved: () => false,
    newSessionId: () => crypto.randomUUID(),
    nonce: (id) => {
      const n = newNonce()
      writeNonce(home, id, n)
      return n
    },
    store: fileSdkStore(home),
    bounds: { graceMs: 0 },
    audit: () => {},
    post: async (_thread, text) => {
      posts.push(text)
      return 'sent'
    },
    ...more,
  }
  runner = new SdkThreadRunner(port)
  return runner
}
async function duringTurn(ready: () => boolean, what: string) {
  await waitFor(() => runner?.stateOf('trip') === 'failed' || ready(), 15_000, what)
  expect(runner?.stateOf('trip'), runner?.entryOf('trip')?.error?.code).not.toBe('failed')
}
const idle = () => duringTurn(() => runner?.stateOf('trip') === 'idle', 'the turn to end')

it('a message in is one reply out through our own reply tool, admitted by the real hub', async () => {
  h = await startHarness({
    home,
    config: (c) => ({
      ...c,
      threads: [
        ...c.threads,
        { ...c.threads[0]!, id: 'trip', name: 'Trip', kind: 'fixed', order: 5, session: 'dedicated', runtime: 'sdk' },
      ],
      dedicated: { enabled: true } as never,
    }),
  })
  await waitFor(() => existsSync(join(home, 'run', 'hub.sock')))
  const supervisor = {
    pid: process.pid,
    heartbeat_at: new Date().toISOString(),
    workers_supported: true,
    reads_control: true,
  }
  writeFileSync(join(home, 'workers.json'), JSON.stringify({ v: 1, supervisor, threads: {} }))
  await h.app.sendMessage('trip', 'What is in this folder?')
  await waitFor(() => existsSync(join(home, 'workers', 'trip')), 5_000, 'the message to reach the thread')
  await start({ ...GOOD, turn: 'reply' }).notify('trip')
  await idle()
  const said = heard()
  expect(JSON.stringify(said.find((x) => x.tool === 'read_inbound'))).toContain('What is in this folder?')
  const replies = h.relay.frames.filter((f) => f.direction === 'from_bridge' && f.frame.type === 'reply')
  expect(replies.map((f) => (f.frame as { message: { text: string } }).message.text)).toEqual(['Two files are here.'])
  expect(posts).toEqual([]) // answered: its last words are not posted as well
  // Main has no voice in this thread, and a job due there runs in Main
  const main = await callTool(h.bridge.ctx, 'reply', { thread_id: 'trip', text: 'From Main' })
  expect(main.isError).toBe(true)
  expect(claude).toBe(0)
})

it('a turn that ends without reply posts its last words once; Codex has our profile and no key', async () => {
  await start(GOOD).notify('trip')
  await idle()
  expect(posts.filter((p) => p.includes('Two files'))).toEqual(['Two files are here.'])
  const all = heard()
  const [first] = all
  expect(first?.args?.[0]).toBe('app-server')
  const settings = first?.args?.join('\n') ?? ''
  expect(settings).not.toContain('":root"') // closed by name, it would stay closed for a command the owner allowed
  expect(settings).toContain('":slash_tmp"="deny"')
  for (const p of [home, join(home, '.ssh'), join(home, '.codex'), '/**[/].env*', '/**[/].env*/**'])
    expect(settings).toContain(`"${p}"="deny"`)
  expect(settings).toContain(`"${work}"={"trust_level"="untrusted"}`)
  expect(first?.codexHome).toBe(join(home, 'secrets', 'chatgpt'))
  expect(first?.env?.filter((k) => /OPENAI|NONCE|TALOS_APP/.test(k))).toEqual([])
  expect(all.find((m) => m.method === 'thread/start')?.params).toMatchObject({
    permissions: 'talos',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    config: {
      'mcp_servers.talos-app': {
        env: { TALOS_APP_WORKER_NONCE: 'in-file' },
        enabled_tools: ['read_inbound', 'reply', 'no_answer', 'talos_help'],
      },
    },
  })
  expect(claude).toBe(0)
})

const answersIn = () =>
  heard()
    .filter((m) => String(m.id).startsWith('ask-'))
    .map((m) => m.result?.decision ?? m.result?.answers ?? m.result?.permissions ?? m.error?.code)
/** The owner at the card: `no` to what the function says, yes to the rest; null: no answer ever comes. */
const owner = (no: (a: ToolAsk) => boolean | null): Partial<SdkThreadPort> => ({
  toolAsks: {
    ask: (a) => {
      cards.push(a)
      const refused = no(a)
      if (refused !== null)
        queueMicrotask(() =>
          runner
            ?.asksOf('trip')
            ?.answer(a.toolUseID, a.nonce, refused ? 'decline' : 'accept', refused ? 'Keep b.' : undefined, {
              'Which one?': 'Red',
            }),
        )
    },
    withdrawn: () => {},
  },
})
const command = (cmd: string, more = {}) => ({
  method: 'item/commandExecution/requestApproval',
  params: { command: cmd, ...more },
})
/** A command that names the places it needs. */
const places = (fileSystem: object, more = {}) => ({ ...more, additionalPermissions: { fileSystem } })
const file = (more = {}) => ({ method: 'item/fileChange/requestApproval', params: more })

it('a grant covers only the displayed change and unsafe requests fail closed', async () => {
  const outside = realpathSync(tempHome())
  symlinkSync(join(outside, 'list.txt'), join(work, 'list.txt'))
  writeFileSync(join(outside, 'list.txt'), 'milk\n')
  const play: Play = {
    ...GOOD,
    turn: 'asks',
    changes: [{ path: join(work, 'list.txt'), kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-milk\n+bread\n' }],
    asks: [
      command(`/bin/zsh -lc 'touch /else/a'`, places({ write: ['/else/a'] }, { reason: 'It lies elsewhere.' })),
      command('rm b', places({ write: ['/else/b'] }, { cwd: '/else' })),
      file(),
      {
        method: 'item/tool/requestUserInput',
        params: { questions: [{ id: 'q1', header: 'Colour', question: 'Which one?', options: [{ label: 'Red' }] }] },
      },
      command('curl x', { additionalPermissions: { network: {} } }),
      command('y', { kind: 'writeStdin' }),
      command('cat /else/a', places({ read: ['/else/a'] })),
      ...[[join(home, '.ssh', 'id')], ['/else/server.pem'], ['/']].map((read) => command('cat k', places({ read }))),
      ...['/else/.zshrc', '/else/.git/hooks/x'].map((at) => command('echo x', places({ write: [at] }))),
      command('cat /else/a'), // names no place: the whole Mac would be open
      command(`echo ${'x'.repeat(20_000)}`, places({ read: ['/else/a'] })), // too long to show whole
      command('cat q', places({ read: ['/else/a” and nothing else'] })),
      file({ grantRoot: '/else' }),
      file({ itemId: 'unknown' }),
      { method: 'item/permissions/requestApproval', params: {} },
      { method: 'item/new/ask', params: {} },
      command('ls', { threadId: 'another' }),
    ],
  }
  await start(
    play,
    owner((a) => String(a.toolInput.command).includes('rm b')),
  ).notify('trip')
  await idle()
  expect(cards.map((c) => [c.toolName, c.kind === 'question' ? '' : c.toolInput])).toEqual([
    ['Bash', { command: 'touch /else/a' }],
    ['Bash', { command: `cd '/else' && rm b` }],
    ['Edit', { file_path: join(outside, 'list.txt'), old_string: 'milk\n', new_string: 'bread\n' }],
    ['AskUserQuestion', ''],
    ['Bash', { command: 'cat /else/a' }],
  ])
  // what the owner wrote to the no reached the agent
  const told = heard().filter((m) => m.method === 'turn/steer')
  expect(told.map((m) => m.params?.input?.[0]?.text).join()).toMatch(/rm b.*\nKeep b\./)
  // the card says what a yes opens: the one place that was named
  expect(cards[0]?.opens?.places).toEqual([{ how: 'write', path: '/else/a' }])
  expect(cards[4]?.opens?.places).toEqual([{ how: 'read', path: '/else/a' }])
  expect(cards.slice(0, 3).every((c) => c.suppressAlwaysAllowRule)).toBe(true)
  const no = 'decline'
  const yes = 'accept'
  const red = { q1: { answers: ['Red'] } }
  expect(answersIn()).toEqual([yes, no, yes, red, no, no, yes, ...Array(10).fill(no), {}, -32601, -32601])
})

it('nobody there to show a card is a no; a Stop takes an open card down and ends the turn, told once', async () => {
  const asks = [command('touch /else/a', places({ write: ['/else/a'] }))]
  await start({ ...GOOD, turn: 'asks', asks }).notify('trip')
  await idle()
  expect(answersIn()).toEqual(['decline'])
  await runner?.stop('trip')
  posts = []
  const r = start(
    { ...GOOD, turn: 'asks', asks },
    owner(() => null),
  )
  await r.notify('trip')
  await duringTurn(() => cards.length === 1, 'the card')
  await r.interrupt('trip', r.entryOf('trip')?.turn_started_at ?? '')
  await idle()
  expect(r.asksOf('trip')?.pending()).toEqual([])
  expect(answersIn()).not.toContain('accept')
  expect(posts).toEqual([stoppedLine('ChatGPT')])
})

for (const deaf of [false, true])
  it(`a second message goes ${deaf ? 'in right after a turn that does not take it' : 'into the turn that runs'}`, async () => {
    const r = start({ ...GOOD, turn: 'waits', ...(deaf ? { deaf } : {}) })
    await r.notify('trip')
    await r.notify('trip')
    await duringTurn(
      () => runner?.stateOf('trip') === 'idle' && r.entryOf('trip')?.turn_started_at === null,
      'both messages',
    )
    expect(posts.filter((p) => p.includes('Both read.'))).toHaveLength(1)
  })

it('after a sleep and after a restart of Talos the same conversation goes on; a changed agent ends the session', async () => {
  await start(GOOD).notify('trip')
  await idle()
  const id = runner?.entryOf('trip')?.session_id ?? ''
  await runner?.park('trip', 'idle')
  await runner?.notify('trip')
  await idle()
  runner?.detach()
  await start(GOOD).notify('trip')
  await idle()
  const resumed = heard().filter((m) => m.method === 'thread/resume')
  expect(resumed.map((m) => m.params?.threadId)).toEqual([id, id])
  expect(heard().filter((m) => m.method === 'thread/start').length).toBe(1)
  said = 'claude'
  await runner?.checkLaunch('trip')
  // the other agent's start cannot come up here: it was tried, Codex was not started again, and ChatGPT's conversation is kept for it
  await waitFor(() => runner?.stateOf('trip') === 'failed', 5_000, 'the session to be ended')
  expect(runner?.entryOf('trip')?.session_id).toBe(id)
})

const refusals: Array<[string, Play | null, SaidAgent, string]> = [
  ['not signed in', { ...GOOD, signedIn: false }, 'chatgpt', notSignedInLine('ChatGPT')],
  ['a Codex below the floor', { ...GOOD, version: '0.177.2' }, 'chatgpt', CHATGPT_LINES.missing],
  ['no Codex', null, 'chatgpt', CHATGPT_LINES.missing],
  ['an agent this build does not know', GOOD, 'other', 'does not know the agent'],
  ['a Codex without our profile', { ...GOOD, profile: ':workspace' }, 'chatgpt', CHATGPT_LINES.keysOpen],
  ['a Codex whose commands can read a key', { ...GOOD, leaks: true }, 'chatgpt', CHATGPT_LINES.keysOpen],
]
for (const [what, play, agent, line] of refusals)
  it(`${what}: the thread does not start, and Claude does not take it`, async () => {
    said = agent
    await start(play).notify('trip')
    expect(runner?.stateOf('trip')).toBe('failed')
    expect(posts.length).toBe(line ? 1 : 0)
    expect(posts.join()).toContain(line)
    expect(claude).toBe(0)
    if (play) expect(existsSync(join(bin, 'heard.jsonl')) && heard().some((m) => m.method === 'turn/start')).toBe(false)
  })

it('a thread whose folder holds everything the person has does not start', async () => {
  const above = () => ({ PATH: `${bin}:/usr/bin:/bin`, HOME: join(work, 'home') })
  mkdirSync(join(work, 'home'))
  await start(GOOD, { loginEnv: above }).notify('trip')
  expect(posts).toEqual([CHATGPT_LINES.folder])
  expect(existsSync(join(bin, 'heard.jsonl'))).toBe(false) // the program was never started
})
