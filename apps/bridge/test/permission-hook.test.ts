import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { type CardT, newUlid, permissionCardAllowsPrimary, WORKER_POINTER_TEXT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { pgidOf } from '../src/hub/server.ts'
import { TOO_LONG_AGENT_CHANGE } from '../src/permission/relay.ts'
import { readWake } from '../src/worker/files.ts'
import { WorkerStore } from '../src/worker/store.ts'
import { eventually, type Harness, sleep, startHarness, waitFor } from './helpers.ts'

// the waits of one test (the harness's start, an owner answer, the hook's reply) add up past bun's 5 s default
setDefaultTimeout(t(30_000))

/** The relay's private state, to see where a hook is (waiting in its grace, holding a twin). */
const internals = (x: Harness) =>
  x.bridge.ctx.permission as unknown as { recentRelay: unknown[]; graceWake: Set<unknown> }

const HOOK = resolve(import.meta.dir, '..', '..', '..', 'kit', 'hooks', 'permission-relay.py')
const NONCE = 'test-nonce-0123456789abcdef'
const DANGEROUS_RM = { command: 'rm -rf /home/alex/projects', description: 'remove the projects folder' }
const myPgid = () => pgidOf(process.pid) as number
/** The pid of the Claude Code this test bridge plays the channel of (a hook from it can have a relay twin). */
const SESSION_PID = 4_242_424

let h: Harness | undefined
const sockets: { destroy(): void }[] = []
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy()
  await h?.stop()
  h = undefined
})

const thread = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  kind: 'fixed',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...extra,
})

/** Every temp folder a test builds a home or a thread's folder in: its real path, as a start records one (a Mac's /var). */
const realTmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)))

async function start() {
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      permission_relay: true,
      threads: [...c.threads, thread('trip', 'Trip', { session: 'dedicated' }), thread('garden', 'Garden')],
      dedicated: { enabled: true },
    })) as never,
  })
  h.bridge.ctx.permission.setHookTimings({ graceMs: 150 })
  h.bridge.ctx.permission.setSessionPids([SESSION_PID])
  h.bridge.ctx.permission.setClientVersion(() => '2.1.312') // as server.ts does from the MCP handshake: a relayed card offers Allow
  // what server.ts's takeOver writes: the hook only talks to the process this file names (here, this test process is the bridge)
  writeFileSync(join(h.home, 'bridge.pid'), JSON.stringify({ pid: process.pid, started_at: '', instance: 'test' }), {
    mode: 0o600,
  })
  writeWorkers(h.home, { trip: myPgid() })
  mkdirSync(join(h.home, 'workers', 'trip'), { recursive: true })
  writeFileSync(join(h.home, 'workers', 'trip', 'nonce'), NONCE)
  // what a start records for the bridge's folder check (worker/project-settings.ts): a folder with no project settings, by
  // its real path as a start records it (a Mac's temp folder is /var/..., really /private/var/...)
  writeFileSync(
    join(h.home, 'workers', 'trip', 'project-check.json'),
    JSON.stringify({ v: 1, folders: [{ folder: realpathSync(h.home), agent_folder: false }] }),
  )
  return h
}

function writeWorkers(home: string, panes: Record<string, number>) {
  const t: Record<string, unknown> = {}
  for (const [id, pane] of Object.entries(panes))
    t[id] = {
      state: 'live',
      session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
      tmux: `t-${id}`,
      pane_pid: pane,
      cwd: home,
      error: null,
    }
  writeFileSync(
    join(home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true },
      threads: t,
    }),
  )
}

type Answer = { t: string; id: string; decision: string; reason?: string }
/** A raw hub client: sends one line, resolves with the first reply line (or null when the hub closed without one). */
function rawCall(home: string, line: Record<string, unknown> | string) {
  const sock = createConnection(join(home, 'run', 'hub.sock'))
  sockets.push(sock)
  sock.setEncoding('utf8')
  let buf = ''
  let settle: (a: Answer | null) => void = () => {}
  const result = new Promise<Answer | null>((r) => {
    settle = r
  })
  sock.on('data', (d: string) => {
    buf += d
    const nl = buf.indexOf('\n')
    if (nl >= 0) settle(JSON.parse(buf.slice(0, nl)) as Answer)
  })
  sock.on('close', () => settle(null))
  sock.on('error', () => settle(null))
  sock.on('connect', () => sock.write(`${typeof line === 'string' ? line : JSON.stringify(line)}\n`))
  return { result, close: () => sock.destroy() }
}

const permLine = (extra: Record<string, unknown> = {}, input: unknown = DANGEROUS_RM) => ({
  t: 'perm',
  id: 'req-1',
  tool_name: 'Bash',
  tool_input: input,
  ...extra,
})
const workerProof = { thread_id: 'trip', nonce: NONCE, pid: process.pid }

const permissionCards = (x: Harness) =>
  x.relay.frames.filter(
    (f) => f.direction === 'from_bridge' && f.frame.type === 'card.create' && f.frame.card.kind === 'permission',
  )
const cardWith = async (x: Harness, text: string): Promise<CardT> =>
  (
    await x.relay.expectFrame(
      'card.create',
      (f) => f.card.kind === 'permission' && (f.card.body ?? '').replace(/\n/g, '').includes(text),
      {
        direction: 'from_bridge',
      },
    )
  ).card
/** The card a hook raised (a relay card in these tests always has the request id abcde). */
const hookCard = async (x: Harness): Promise<CardT> => {
  let found: CardT | undefined
  await eventually(() => {
    found = permissionCards(x)
      .map((f) => (f.frame as { card: CardT }).card)
      .find((c) => (c.payload as { request_id?: string }).request_id !== 'abcde')
    expect(found).toBeDefined()
  })
  return found as CardT
}
const approve = async (x: Harness, card: CardT) =>
  x.app.resolveCard(card, 'primary', card.payload_hash, { stepup_token: x.relay.mintStepup(`card:${card.id}`) })

test('bidi commands are marked for approval and stay out of message history', async () => {
  const x = await start()
  const count = () => (x.bridge.ctx.store.db.query('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n
  const before = count()
  const call = rawCall(x.home, permLine({}, { command: 'echo ok \u202e~ fr- mr' }))
  const card = await cardWith(x, 'echo ok')
  expect(count()).toBe(before)
  expect(card.body).toContain('[U+202E]')
  expect(permissionCardAllowsPrimary(card)).toBe(true)
  await approve(x, card)
  expect(await call.result).toMatchObject({ decision: 'allow' })
})

describe('no decision unless the owner answered', () => {
  test('the owner never answers: the card closes at the ceiling and the hook gets none; a late Allow is refused', async () => {
    const x = await start()
    x.bridge.ctx.permission.setHookTimings({ maxWaitMs: 400 })
    const call = rawCall(x.home, permLine())
    const card = await cardWith(x, 'rm -rf')
    expect(await call.result).toMatchObject({ decision: 'none', reason: 'timeout' })
    const gone = await x.relay.expectFrame('card.update', (f) => f.card_id === card.id && f.state === 'expired', {
      direction: 'from_bridge',
    })
    expect(gone.reason).toBe('timeout')
    await approve(x, card)
    // the relay itself knows the card is expired and turns the tap away; the bridge would refuse it too (permission_closed)
    const err = await x.relay.expectFrame('error', (e) => e.code === 'card_expired', { direction: 'to_app' })
    expect(err.code).toBe('card_expired')
    expect(x.bridge.ctx.permission.precheck(card.id, 'primary')).toMatchObject({ ok: false, code: 'permission_closed' })
    expect(x.bridge.ctx.permission.openCount).toBe(0)
  })

  test('the setting is switched off while a hook waits: the hook gets none and the card closes', async () => {
    const x = await start()
    const call = rawCall(x.home, permLine())
    const card = await cardWith(x, 'rm -rf')
    const cfgPath = join(x.home, 'config.json')
    const cfg = JSON.parse(require('node:fs').readFileSync(cfgPath, 'utf8'))
    writeFileSync(cfgPath, JSON.stringify({ ...cfg, permission_relay: false }), { mode: 0o600 })
    await x.bridge.poll()
    expect(await call.result).toMatchObject({ decision: 'none', reason: 'relay_off' })
    await x.relay.expectFrame('card.update', (f) => f.card_id === card.id && f.state === 'expired', {
      direction: 'from_bridge',
    })
  })
})

describe('no double cards', () => {
  const relayParams = (input: string) => ({
    request_id: 'abcde',
    tool_name: 'Bash',
    description: 'Run it',
    input_preview: input,
  })
  const main = { pid: SESSION_PID, cwd: '/srv/proj' }

  test('a repeated id: nothing is sent either way; Allow says why, Deny clears the card from the phone', async () => {
    const x = await start()
    const perm = x.bridge.ctx.permission
    await perm.onRequest(relayParams('{"command": "ls"}'))
    await perm.onRequest(relayParams('{"command": "ls"}')) // the same id again
    const repeated = x.bridge.ctx.ledger
      .list('pending')
      .filter((row) => row.binding.kind === 'permission')
      .at(-1)
    expect(repeated).toBeDefined()
    const allow = perm.precheck(repeated?.id ?? '', 'primary')
    expect(allow).toMatchObject({ handled: true, ok: false, code: 'permission_hidden' })
    expect(x.bridge.ctx.ledger.get(repeated?.id ?? '')?.state).toBe('pending') // Allow leaves it as it was
    // Deny clears it from the phone (he can dismiss it), and still sends nothing
    const deny = perm.precheck(repeated?.id ?? '', 'kill')
    expect(deny).toMatchObject({ handled: true, ok: false, code: 'permission_hidden' })
    expect(x.bridge.ctx.ledger.get(repeated?.id ?? '')?.state).not.toBe('pending')
  })

  test('whitespace is not deleted when comparing: `rm -rf a b` is not `rm -rf ab`', async () => {
    const x = await start()
    await x.bridge.ctx.permission.onRequest(relayParams('{"command": "rm -rf ab"}'))
    const call = rawCall(x.home, permLine(main, { command: 'rm -rf a b' }))
    const card = await hookCard(x)
    expect(permissionCards(x)).toHaveLength(2)
    await x.app.resolveCard(card, 'kill', card.payload_hash)
    expect(await call.result).toMatchObject({ decision: 'deny' })
  })

  test('two identical requests at once get TWO cards, and one Allow releases exactly one hook', async () => {
    const x = await start()
    const a = rawCall(x.home, permLine({ id: 'a', session_id: 's1' }))
    const b = rawCall(x.home, permLine({ id: 'b', session_id: 's1' }))
    await eventually(() => expect(permissionCards(x)).toHaveLength(2))
    const [c1, c2] = permissionCards(x).map((f) => (f.frame as { card: CardT }).card)
    expect(c1?.id).not.toBe(c2?.id)
    await approve(x, c1 as CardT)
    const first = await Promise.race([a.result.then((r) => ['a', r] as const), b.result.then((r) => ['b', r] as const)])
    expect(first[1]).toMatchObject({ decision: 'allow' })
    const other = first[0] === 'a' ? b : a
    expect(await Promise.race([other.result, sleep(300).then(() => 'still waiting')])).toBe('still waiting') // timing-ok: negative window: one Allow releases exactly one hook
    await x.app.resolveCard(c2 as CardT, 'kill', (c2 as CardT).payload_hash)
    expect(await other.result).toMatchObject({ decision: 'deny' })
  })
})

test('a Bash call with an extra key (a sandbox override) is shown whole as JSON, never as just the command', async () => {
  const x = await start()
  rawCall(x.home, permLine({}, { command: 'ls', dangerouslyDisableSandbox: true }))
  const card = await cardWith(x, 'dangerouslyDisableSandbox')
  expect(card.body).toBe('{"command":"ls","dangerouslyDisableSandbox":true}')
})

describe('the real hook script, end to end', () => {
  const callJson = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      session_id: 'abc',
      cwd: '/home/alex',
      permission_mode: 'bypassPermissions',
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: DANGEROUS_RM,
      permission_suggestions: [],
      ...extra,
    })
  function runHook(env: Record<string, string>, stdin: string) {
    const p = Bun.spawn(['python3', HOOK], {
      // Claude Code starts its hooks with setsid on macOS and Linux.
      detached: true,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: env.HOME ?? '/nonexistent',
        TALOS_TEST_SANDBOX: process.env.TALOS_TEST_SANDBOX ?? '',
        ...env,
      },
      stdin: new Blob([stdin]),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    return {
      p,
      out: (async () => ({
        stdout: await new Response(p.stdout).text(),
        stderr: await new Response(p.stderr).text(),
        code: await p.exited,
      }))(),
    }
  }

  test('a detached pane hook gets its thread’s card and returns the owner’s approval', async () => {
    const x = await start()
    const run = runHook(
      {
        TALOS_APP_HOME: x.home,
        TALOS_APP_PERM_HOOK_SOURCE: 'worker',
        TALOS_APP_WORKER_THREAD: 'trip',
        TALOS_APP_WORKER_NONCE: NONCE,
        CLAUDE_PID: String(process.pid),
      },
      callJson(),
    )
    const card = await cardWith(x, 'rm -rf')
    expect(pgidOf(run.p.pid)).toBe(run.p.pid)
    expect(run.p.pid).not.toBe(myPgid())
    expect(card.thread_id).toBe('trip')
    await approve(x, card)
    expect(JSON.parse((await run.out).stdout).hookSpecificOutput.decision.behavior).toBe('allow')
  })

  test('pane membership alone does not establish hook ancestry', async () => {
    const x = await start()
    const sibling = Bun.spawn(['sleep', '60'])
    try {
      const hub = x.bridge.hub
      if (!hub) throw new Error('expected a live hub')
      expect(pgidOf(sibling.pid)).toBe(myPgid())
      const proof = { ...workerProof, pid: sibling.pid }
      expect(hub['checkWorkerProof'](proof, process.pid, 'pane-hook')?.code).toBe('not_owner')
      expect(hub['checkWorkerProof'](proof, undefined, 'pane-hook')?.code).toBe('not_owner')
    } finally {
      sibling.kill()
      await sibling.exited
    }
  })

  test('the end of a turn: a waiting message the Mac could not type a line for sends the session to read it, once, and is never lost', async () => {
    const x = await start()
    const store = new WorkerStore(x.bridge.ctx.store.db)
    const now = Date.now()
    const id = `m_${newUlid()}`
    store.addRoute({
      message_id: id,
      thread_id: 'trip',
      notification: { content: 'Book the train', meta: { message_id: id, thread_id: 'trip', trust: 'owner' } },
      woke_at: now - 60_000,
      deadline_at: now + 600_000,
      cold: false,
    } as never)
    const until = new Date(now + 540_000).toISOString()
    const owe = (extra: Record<string, unknown>) => {
      const file = join(x.home, 'workers.json')
      const all = JSON.parse(readFileSync(file, 'utf8'))
      Object.assign(all.threads.trip, { enter_owed: undefined, ...extra })
      writeFileSync(file, JSON.stringify(all))
    }
    const stop = async (nonce = NONCE) => {
      const env = { TALOS_APP_HOME: x.home, TALOS_APP_PERM_HOOK_SOURCE: 'worker', TALOS_APP_WORKER_THREAD: 'trip' }
      const run = runHook(
        { ...env, TALOS_APP_WORKER_NONCE: nonce, CLAUDE_PID: String(process.pid) },
        JSON.stringify({ hook_event_name: 'Stop', session_id: 's1', stop_hook_active: false }),
      )
      return (await run.out).stdout
    }
    const handed = join(x.home, 'workers', 'trip', 'handed')
    // the line is typed already: the Mac hands this one over
    owe({ pointer_owed_until: until, enter_owed: true })
    expect(await stop()).toBe('')
    owe({ pointer_owed_until: until, state: 'stopping' }) // a park waits for this turn to end
    expect(await stop()).toBe('')
    owe({ pointer_owed_until: until, state: 'busy' })
    expect(await stop('nope-nope-nope-nope-nope')).toBe('')
    expect(existsSync(handed)).toBe(false)
    expect(JSON.parse(await stop())).toEqual({ decision: 'block', reason: WORKER_POINTER_TEXT })
    expect(JSON.parse(readFileSync(handed, 'utf8'))).toEqual({ v: 1, until })
    expect(await stop()).toBe('')
    // still unread a minute later: the Mac is asked for a typed line after all
    expect(readWake(x.home, 'trip')).toBeUndefined()
    x.bridge.hub?.['turnEnds']['lookAgain']('trip', [id])
    expect(readWake(x.home, 'trip')?.message_ids).toEqual([id])
  })

  test('a thread session with the wrong nonce: no card, no output, exit 0', async () => {
    const x = await start()
    const run = runHook(
      {
        TALOS_APP_HOME: x.home,
        TALOS_APP_PERM_HOOK_SOURCE: 'worker',
        TALOS_APP_WORKER_THREAD: 'trip',
        TALOS_APP_WORKER_NONCE: 'nope-nope-nope-nope-nope',
        CLAUDE_PID: String(process.pid),
      },
      callJson(),
    )
    const r = await run.out
    expect(r).toMatchObject({ stdout: '', code: 0 })
    expect(permissionCards(x)).toHaveLength(0)
  })

  test('an unattended claude -p run (CLAUDE_CODE_SESSION_ATTENDED=0): no card, no output', async () => {
    const x = await start()
    const r = await runHook({ TALOS_APP_HOME: x.home, CLAUDE_CODE_SESSION_ATTENDED: '0' }, callJson()).out
    expect(r).toMatchObject({ stdout: '', code: 0 })
    expect(permissionCards(x)).toHaveLength(0)
  })

  // run/hub.sock, and hub.sock where the socket was before (the hook falls back to it while run/hub.sock is not there)
  test.each(['run/hub.sock', 'hub.sock'])(
    'a stand-in listener on %s (another process than the one in bridge.pid) never sees the call and gives no allow',
    async (at) => {
      const x = await start()
      const fakeHome = realTmp('phf-')
      mkdirSync(join(fakeHome, 'run'), { mode: 0o700 })
      writeFileSync(join(fakeHome, 'bridge.pid'), JSON.stringify({ pid: process.pid, started_at: '', instance: 'x' }))
      const seen = join(fakeHome, 'seen')
      const fake = Bun.spawn(
        [
          'python3',
          '-c',
          `import os,socket,sys\nos.chdir(sys.argv[1])\ns=socket.socket(socket.AF_UNIX);s.bind(sys.argv[2]);s.listen(1);open('up','w').write('1')\nc,_=s.accept();c.settimeout(2)\ntry:\n  d=c.recv(65536)\nexcept Exception:\n  d=b''\nopen('seen','wb').write(d)\nc.sendall(b'{"t":"perm_result","id":"x","decision":"allow"}\\n')`,
          fakeHome,
          at,
        ],
        { stdout: 'ignore', stderr: 'ignore' },
      )
      sockets.push({ destroy: () => fake.kill() })
      await eventually(() => expect(existsSync(join(fakeHome, 'up'))).toBe(true))
      const r = await runHook({ TALOS_APP_HOME: fakeHome }, callJson()).out
      expect(r).toMatchObject({ stdout: '', code: 0 })
      await fake.exited
      expect(readFileSync(seen).length).toBe(0) // the tool input was never sent to it
      expect(permissionCards(x)).toHaveLength(0)
    },
  )
})

describe('a thread session whose folder’s project settings changed mid-session (checked at every request)', () => {
  // what the start records (worker/project-settings.ts): the folder the session runs in, out of the session's reach
  // what a start records; a thread folder's session loads only the user's settings
  const record = (
    home: string,
    folder: string,
    agentFolder = false,
    sources: string | null = agentFolder ? null : 'user',
  ) =>
    writeFileSync(
      join(home, 'workers', 'trip', 'project-check.json'),
      JSON.stringify({ v: 1, folders: [{ folder, agent_folder: agentFolder }], sources }),
    )
  const folderWith = (settings: unknown) => {
    const folder = realTmp('talos-proj-')
    mkdirSync(join(folder, '.claude'))
    writeFileSync(join(folder, '.claude', 'settings.json'), JSON.stringify(settings))
    return folder
  }
  test('the agent folder (its files load as Main’s do): a setting it may not carry gets no card', async () => {
    const x = await start()
    const folder = folderWith({ env: { LD_PRELOAD: '/x.so' } })
    record(x.home, folder, true)
    for (const id of ['req-1', 'req-2']) {
      const a = await rawCall(x.home, permLine({ ...workerProof, id })).result
      expect(a).toMatchObject({ t: 'perm_result', id, decision: 'none', reason: 'project_settings' })
    }
    expect(permissionCards(x)).toHaveLength(0)
  })
  test('Mac pane hooks can ask without a launch record while SDK requests require it', async () => {
    const x = await start()
    rmSync(join(x.home, 'workers', 'trip', 'project-check.json'))
    const hub = x.bridge.hub
    if (!hub) throw new Error('expected a live hub')
    expect(hub['settingsRefusal']('trip', 'permission request', 'pane', 'darwin')).toBeNull()
    expect(hub['settingsRefusal']('trip', 'permission request', 'sdk', 'darwin')).toBe('project_settings')
    expect(hub['settingsRefusal']('_main', 'permission request', 'sdk', 'darwin')).toBe('project_settings')
    writeFileSync(join(x.home, 'workers', 'trip', 'project-check.json'), '{')
    expect(hub['settingsRefusal']('trip', 'permission request', 'pane', 'darwin')).toBe('project_settings')
  })
  test('the agent folder: a .git pointer written after the start (a root the start never saw) is refused at the next request', async () => {
    const x = await start()
    const folder = folderWith({})
    record(x.home, folder, true)
    // the thread fakes a worktree whose canonical root is a folder of its choosing
    const elsewhere = folderWith({})
    mkdirSync(join(elsewhere, '.git', 'worktrees', 'w'), { recursive: true })
    writeFileSync(join(elsewhere, '.git', 'worktrees', 'w', 'commondir'), '../..\n')
    writeFileSync(join(folder, '.git'), `gitdir: ${join(elsewhere, '.git', 'worktrees', 'w')}\n`)
    const a = await rawCall(x.home, permLine({ ...workerProof, id: 'req-root' })).result
    expect(a).toMatchObject({ decision: 'none', reason: 'project_settings' })
  })
})

test('a risky edit too long for a card is denied with the full reason', async () => {
  const x = await start()
  const dir = realTmp('agents-')
  mkdirSync(join(dir, '.claude', 'agents'), { recursive: true })
  const file = join(dir, '.claude', 'agents', 'big.md')
  const content = `---\nname: big\nhooks:\n  PreToolUse: []\n---\n${'pad '.repeat(6000)}`
  const call = rawCall(x.home, permLine({ ...workerProof, tool_name: 'Write' }, { file_path: file, content }))
  const r = await call.result
  expect(r).toMatchObject({ decision: 'deny' })
  expect(r?.reason).toBe(TOO_LONG_AGENT_CHANGE)
  expect(permissionCards(x)).toHaveLength(0)
  rmSync(dir, { recursive: true, force: true })
})

describe('a slow relay card send never makes the hook raise a second card', () => {
  const relayParams = (input: string) => ({
    request_id: 'abcde',
    tool_name: 'Bash',
    description: 'Run it',
    input_preview: input,
  })
  const git = { command: 'git push origin main' }
  const main = { pid: SESSION_PID, cwd: '/srv/proj' }
  const GIT_PREVIEW = '{"command": "git push origin main"}'

  /** Holds the channel relay's card.create (request id abcde) until the test releases or fails it; the hook's own cards pass. */
  function holdRelaySend(x: Harness) {
    const t = x.bridge.ctx.transport as unknown as { sendDurable: (f: unknown) => Promise<unknown> }
    const real = t.sendDurable
    let fail: () => void = () => {}
    t.sendDurable = function (this: unknown, f: unknown) {
      const fr = f as { type: string; card?: { kind: string; payload?: { request_id?: string } } }
      if (fr.type !== 'card.create' || fr.card?.kind !== 'permission' || fr.card.payload?.request_id !== 'abcde')
        return real.call(this, f)
      return new Promise((_, rej) => {
        fail = () => rej(new Error('relay down'))
      })
    }
    return { fail: () => fail() }
  }
  /** The hook has taken the relay card noted before it (the twin) and now waits on that card's send. */
  const hookTookTwin = (x: Harness) =>
    waitFor(() => internals(x).recentRelay.length === 0, t(5000), 'the hook to take the relay twin')
  /** A hook wait long enough that a lost answer shows as a hang, not as a timeout answer. */
  const longWait = (x: Harness) => x.bridge.ctx.permission.setHookTimings({ maxWaitMs: 60_000 })
  const raced = <T>(p: Promise<T>, ms = 3_000) =>
    Promise.race([p, sleep(ms).then(() => 'still waiting' as const)]) as Promise<T | 'still waiting'>

  test('(b) slow send, then failure: the hook that took the twin raises its own card and the owner answer reaches it', async () => {
    const x = await start()
    longWait(x)
    const hold = holdRelaySend(x)
    const sending = x.bridge.ctx.permission.onRequest(relayParams(GIT_PREVIEW))
    const call = rawCall(x.home, permLine(main, git))
    await hookTookTwin(x)
    hold.fail()
    await sending
    const card = await hookCard(x)
    expect(permissionCards(x)).toHaveLength(1)
    await approve(x, card)
    expect(await raced(call.result)).toMatchObject({ decision: 'allow' })
  })
})
