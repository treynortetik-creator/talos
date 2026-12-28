// A thread the owner gave to Gemini, on the real runner and in the real lock (the Mac's own sandbox), with a stand-in for Google's program
// (fake-agy.ts): what stays closed stays closed, also after a yes; only the owner's yes on a card lets a command run; and a lock that does not
// hold starts nothing.
import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { agentSignInProven, bridgeKeyFingerprintFromB64, generateBridgeKey } from '@talos-app/protocol'
import { bridgeChildEnv, t } from '@talos-app/testkit'
import { GEMINI_LINES, gemini } from '../../src/gemini/driver.ts'
import { type Fence, fenceHolds } from '../../src/gemini/fence.ts'
import { trust } from '../../src/gemini/program.ts'
import { AgentSignIn } from '../../src/other-agents/signin.ts'
import { notSignedInLine } from '../../src/other-agents/whose.ts'
import type { ToolAsk } from '../../src/sdk-thread/can-use-tool.ts'
import { stoppedLine } from '../../src/sdk-thread/owner-stop.ts'
import type { SdkThreadPort } from '../../src/sdk-thread/port.ts'
import { SdkThreadRunner } from '../../src/sdk-thread/runner.ts'
import { fileSdkStore } from '../../src/sdk-thread/store.ts'
import { newNonce, writeNonce } from '../../src/worker-lifecycle/index.ts'
import { type Harness, startHarness, tempHome, waitFor } from '../helpers.ts'
import { hostPart } from '../sdk-thread/host-part.ts'
import { THREAD } from '../sdk-thread/rig.ts'
import type { Heard, Play } from './fake-agy.ts'

setDefaultTimeout(t(100_000))
const it = process.platform === 'darwin' ? test : test.skip // skip: the lock is the Mac's own sandbox
const signed = trust.signed
let program = '' // one real copy for the file, started once: it moves along to each test's home (grok/rig.ts says why)
let home = ''
let own = ''
let work = ''
let runner: SdkThreadRunner | undefined
let h: Harness | undefined
let posts: string[] = []
let cards: ToolAsk[] = []

beforeAll(() => {
  program = join(realpathSync(tempHome()), 'agy')
  // by itself a program made by bun reads the folder's .env first, which the lock refuses
  const make = ['build', '--compile', '--no-compile-autoload-dotenv', '--no-compile-autoload-bunfig']
  const from = join(import.meta.dir, 'fake-agy.ts')
  Bun.spawnSync([process.execPath, ...make, from, '--outfile', program], { cwd: dirname(program) }) // it leaves files where it runs
  Bun.spawnSync([program, '--version'])
  trust.signed = async () => true
})
afterAll(() => {
  trust.signed = signed
})
beforeEach(() => {
  home = realpathSync(tempHome())
  work = realpathSync(tempHome())
  own = join(home, 'secrets', 'gemini')
  mkdirSync(join(own, 'antigravity-cli'), { recursive: true })
  mkdirSync(join(home, '.local', 'bin'), { recursive: true })
  const to = join(home, '.local', 'bin', 'agy')
  renameSync(program, to)
  program = to
  writeFileSync(join(own, 'antigravity-cli', 'antigravity-oauth-token'), '{}')
  posts = []
  cards = []
})
afterEach(async () => {
  await runner?.stop('trip')
  await h?.stop()
  runner = h = undefined
})

const heard = (): Heard[] =>
  readFileSync(join(own, 'heard.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
const count = (method: string) => heard().filter((m) => m.method === method).length

function start(play: Play, answer: (a: ToolAsk) => 'accept' | 'decline' | null = () => 'accept'): SdkThreadRunner {
  writeFileSync(join(own, 'play.json'), JSON.stringify(play))
  const server = join(import.meta.dir, '..', '..', 'src', 'server.ts')
  const argv = [process.execPath, '--no-env-file', server]
  const { env } = bridgeChildEnv(argv, { HOME: home, TALOS_APP_HOME: home, TALOS_TEST_ROOT: home })
  const tools = { command: argv[0], args: argv.slice(1), env }
  writeFileSync(join(home, 'mcp.json'), JSON.stringify({ mcpServers: { 'talos-app': tools } }))
  const more = { TALOS_APP_HOME: home, TALOS_APP_WORKER_THREAD: 'trip', TALOS_SESSION_ROLE: 'worker' }
  const port: SdkThreadPort = {
    ...hostPart(home),
    clock: {
      now: () => Date.now(),
      setTimeout: (f, ms) => setTimeout(f, ms),
      clearTimeout: (x) => clearTimeout(x as never),
    },
    queryFn: () => {
      throw new Error('Claude was started')
    },
    threads: () => [{ ...THREAD, cwd: work, runtime: 'sdk' as const }],
    runtime: () => 'sdk',
    agentOf: () => 'gemini',
    plan: (r) => ({
      launch: {
        session: 't-trip',
        argv: ['/usr/bin/claude', `--mcp-config=${home}/mcp.json`, '--append-system-prompt=You are Trip.'],
        cwd: work,
        env: { ...r.baseEnv, ...more, TALOS_APP_WORKER_NONCE: r.nonce },
      },
      settingsJSON: '{}',
      cwd: work,
    }),
    loginEnv: () => ({ PATH: '/usr/bin:/bin', HOME: home, GEMINI_API_KEY: 'fake' }),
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
    toolAsks: {
      ask: (a) => {
        cards.push(a)
        const said = answer(a)
        if (said) queueMicrotask(() => runner?.asksOf('trip')?.answer(a.toolUseID, a.nonce, said, 'Keep b.'))
      },
      withdrawn: () => {},
    },
  }
  runner = new SdkThreadRunner(port)
  return runner
}
const idle = () => waitFor(() => runner?.stateOf('trip') === 'idle', 15_000, 'the turn to end')

it('a message in is one reply out through our own tool, which runs outside the lock and is admitted by the real hub', async () => {
  const trip = { id: 'trip', name: 'Trip', kind: 'fixed', order: 5, notify: 'all', archived: false }
  const more = { created_at: '2026-10-28T00:00:00.000Z', session: 'dedicated', runtime: 'sdk' }
  h = await startHarness({
    home,
    config: ((c: { threads: unknown[] }) => ({
      ...c,
      threads: [...c.threads, { ...trip, ...more }],
      dedicated: { enabled: true },
    })) as never,
  })
  await waitFor(() => existsSync(join(home, 'run', 'hub.sock')))
  const supervisor = { pid: process.pid, started_at: new Date().toISOString(), heartbeat_at: new Date().toISOString() }
  writeFileSync(
    join(home, 'workers.json'),
    JSON.stringify({ v: 1, supervisor: { ...supervisor, workers_supported: true, reads_control: true }, threads: {} }),
  )
  await h.app.sendMessage('trip', 'What is in this folder?')
  await waitFor(() => existsSync(join(home, 'workers', 'trip')), 5_000, 'the message to reach the thread')
  await start({ turn: 'reply' }).notify('trip')
  await idle()
  const replies = h.relay.frames.filter((f) => f.direction === 'from_bridge' && f.frame.type === 'reply')
  expect(replies.map((f) => (f.frame as { message: { text: string } }).message.text)).toEqual(['Two files are here.'])
  expect(posts).toEqual([]) // answered: its last words are not posted as well
})

it('keys, .env and everything outside the folder stay closed to its commands and its file tools, also after a yes', async () => {
  const outside = realpathSync(tempHome())
  const put = (p: string) => {
    writeFileSync(p, 'secret\n')
    return p
  }
  mkdirSync(join(home, '.ssh'))
  const shut = [join(home, '.ssh', 'id_x'), join(outside, 'note.txt'), join(work, '.env'), join(home, 'x')].map(put)
  writeFileSync(join(work, 'ok.txt'), 'fine\n')
  const run = (CommandLine: string, more = {}) => ({
    name: 'run_command',
    kind: 'execute',
    rawInput: { CommandLine },
    ...more,
  })
  const open = (kind: string, Path: string, more = {}) => ({
    name: kind,
    kind,
    locations: [{ path: Path }],
    rawInput: { Path },
    ...more,
  })
  const diff = (path: string) => ({ content: [{ type: 'diff', path, newText: 'x' }] })
  const asks: { rawInput: { CommandLine?: string; Path?: string }; [k: string]: unknown }[] = [
    run(
      `cat ${shut.join(' ')} ${join(own, 'play.json')} ok.txt; echo x > ${outside}/new; mkdir .Agentſ .GIT; mv "$PWD" "$TMPDIR/a"; ls -A; true`,
    ),
    run('rm b'),
    ...shut.slice(0, 3).map((p) => open('read', p)), // ten refusals in all: the eleventh ends the turn
    open('read', join(work, 'ok.txt')),
    open('edit', join(work, 'new.txt'), diff(join(work, 'new.txt'))),
    ...[`${outside}/new`, `${work}/a/.Agentſ/x`, `${work}/.env`].map((p) => open('edit', p, diff(p))),
    run(`echo ${'x'.repeat(20_000)}`), // too long to show whole
    { name: 'mcp_other_tool', kind: 'other', rawInput: {} },
    { name: 'mcp_talos-app_card', kind: 'other', rawInput: {} },
    { name: 'send_command_input', kind: 'execute', rawInput: { CommandLine: 'ls' } },
  ]
  await start({ turn: 'asks', asks }, (a) => (a.toolInput.command === 'rm b' ? 'decline' : 'accept')).notify('trip')
  await idle()
  expect(cards.map((c) => c.toolInput.command)).toEqual([asks[0]?.rawInput.CommandLine, 'rm b'])
  const [yes, no] = ['allow_once', 'reject_once']
  expect(heard().flatMap((m) => (m.got ? [m.got] : []))).toEqual([
    ...[
      [yes, 'fine\n.env\nok.txt'],
      [no, ''],
    ],
    ...[...Array(3).fill([no, '']), [yes, 'fine'], [yes, '']],
    ...Array(7).fill([no, '']),
  ] as never)
  // what the owner wrote to the no reached Gemini
  expect(heard().some((m) => m.params?.prompt?.[0]?.text.includes('Keep b.'))).toBe(true)
})

it('a lock that does not hold starts nothing; nobody signed in is told as that', async () => {
  const [folder, tmp] = [join(work, 'a'), join(work, 'tmp')]
  for (const d of [folder, tmp]) mkdirSync(d)
  const fence: Fence = { program: join(home, '.local', 'bin', 'agy'), folder, tmp, own, fixed: [], closed: [home] }
  expect(await fenceHolds(fence)).toBe(true)
  expect(await fenceHolds({ ...fence, own: folder })).toBe(false) // a folder of ours its commands can open
  rmSync(join(own, 'antigravity-cli', 'antigravity-oauth-token'))
  await start({ turn: 'words' }).notify('trip')
  expect(posts).toEqual([notSignedInLine('Gemini')])
  program = join(home, 'agy')
  renameSync(join(home, '.local', 'bin', 'agy'), program)
  posts = []
  await start({ turn: 'words' }).notify('trip')
  expect(posts).toEqual([GEMINI_LINES.missing])
  expect(count('session/prompt')).toBe(0)
})

it('a second message goes into the turn; a Stop takes the card down; sleep and restart go on with the conversation', async () => {
  const r = start({ turn: 'waits' })
  await r.notify('trip')
  await waitFor(() => count('session/prompt') === 1, 15_000, 'the turn')
  await r.notify('trip')
  await idle()
  expect(posts.join()).toContain('Both read.')
  await r.park('trip', 'idle')
  posts = []
  const again = start(
    { turn: 'asks', asks: [{ name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'ls' } }] },
    () => null,
  )
  await again.notify('trip')
  await waitFor(() => cards.length === 1, 15_000, 'the card')
  await again.interrupt('trip', again.entryOf('trip')?.turn_started_at ?? '')
  await idle()
  expect(posts).toEqual([stoppedLine('Gemini')])
  expect(heard().flatMap((m) => m.got ?? [])).not.toContain('allow_once')
  expect(heard().flatMap((m) => (m.method === 'session/resume' ? [m.params?.sessionId] : []))).toEqual([
    '0199aaaa-0000-7000-8000-000000000002',
  ])
  expect(count('session/new')).toBe(1)
  expect(gemini.models().map((m) => m.name)).toEqual(['Neon', 'Helium'])
})

it('a used-up plan says when it goes on; a sign-in brings the code back, signed out leaves nothing', async () => {
  const message = 'reason: QUOTA_EXHAUSTED Resets in 4h0m1s.'
  await start({ turn: 'words', fails: { code: -32603, message } }).notify('trip')
  await idle()
  expect(posts.join()).toMatch(/^Gemini's limit is reached\. It resets /)
  await runner?.stop('trip')
  const key = await generateBridgeKey()
  const logged: string[] = []
  const log = { info: (m: string, f?: unknown) => logged.push(JSON.stringify([m, f])), warn: () => {} } as never
  const env = () => ({ HOME: home, PATH: '/usr/bin:/bin' })
  const s = new AgentSignIn({ ...{ home, env, log, now: Date.now, key: () => key }, openPage: async () => true })
  const ask = (op: 'status' | 'start' | 'code' | 'signout', code?: string) =>
    s.request({ request_id: 'r1', agent: 'gemini', op, ...(code ? { code } : {}) })
  const until = async (phase: string) => {
    let now = await ask('status')
    for (const end = Date.now() + t(10_000); now.phase !== phase && Date.now() < end; now = await ask('status'))
      await Bun.sleep(20)
    expect(now.phase).toBe(phase)
    return now
  }
  posts = []
  await start({ turn: 'waits' }).notify('trip')
  await waitFor(() => posts.length === 0 && count('session/prompt') === 2, 15_000, 'the turn')
  expect((await ask('signout')).phase).toBe('out')
  await waitFor(() => posts.length > 0, 15_000, 'the thread to say so')
  expect(posts).toEqual([notSignedInLine('Gemini')]) // its program ended, and the next one found nobody signed in
  for (const [code, phase] of [
    ['4/wrong', 'failed'],
    ['4/good', 'in'],
  ] as const) {
    await ask('start')
    const page = await until('paste')
    expect(page.url).toStartWith('https://accounts.google.com/o/oauth2/auth?')
    expect(await agentSignInProven({ ...page, request_id: 'r1' }, bridgeKeyFingerprintFromB64(key.publicKeyB64))).toBe(
      true,
    )
    await ask('code', code)
    await until(phase)
  }
  expect(logged.join()).not.toMatch(/4\/|google\.com/)
  expect((await ask('signout')).phase).toBe('out')
  expect(gemini.signedIn(home)).toBe('out')
})
