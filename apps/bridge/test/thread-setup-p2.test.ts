import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type CardT, CONFIG_PROPOSE_FEATURE, newId } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { eventually, type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

const MIN = 60_000
const RELAY = { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] }
const text = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? ''

let h: Harness | undefined
let top = ''
let home = ''
let agent = ''
const savedAgentDir = process.env.TALOS_AGENT_DIR

beforeEach(() => {
  // /tmp, not TMPDIR: a folder inside a hidden folder is refused by design. HOME is the owner's home the folder rules read.
  top = realpathSync(mkdtempSync(join(realpathSync('/tmp'), 'talos-setup-p2-')))
  home = join(top, 'home')
  agent = join(home, 'agent')
  for (const d of ['agent', 'site/a', 'site/b', 'site2', 'other', 'farm', 'farm2', 'barn', '.claude'])
    mkdirSync(join(home, d), { recursive: true })
  process.env.TALOS_AGENT_DIR = agent
})
afterEach(async () => {
  if (savedAgentDir === undefined) delete process.env.TALOS_AGENT_DIR
  else process.env.TALOS_AGENT_DIR = savedAgentDir
  await h?.stop()
  h = undefined
  rmSync(top, { recursive: true, force: true })
})

const thread = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  kind: 'agent',
  order: 5,
  notify: 'all',
  voice_context: 'recent',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...extra,
})
const dedicated = (cwd: string, extra: Record<string, unknown> = {}) => ({
  session: 'dedicated',
  session_opts: { cwd },
  ...extra,
})

function macSays(dir: string, threads = {}) {
  writeFileSync(
    join(dir, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: {
        pid: 1,
        heartbeat_at: new Date(Date.now() + 30 * MIN).toISOString(),
        workers_supported: true,
        subthreads_supported: true,
        subthreads_own_folder: true,
        subthreads_shared_folder: true,
        subthreads_folderless_parent: true,
      },
      threads,
    }),
  )
}

async function start(o: { lock?: boolean; extra?: unknown[]; noSwitch?: boolean } = {}) {
  h = await startHarness({
    relay: RELAY,
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      ...(o.lock ? { settings_lock: true } : {}),
      ...(o.noSwitch ? {} : { dedicated: { enabled: true } }),
      threads: [
        ...c.threads,
        thread('daily', 'Daily'),
        thread('work', 'Work', dedicated(join(home, 'site'))),
        thread('kid', 'Kid', dedicated(join(home, 'site', 'a'), { parent_id: 'work' })),
        thread('other', 'Other', dedicated(join(home, 'other'))),
        thread('shared', 'Shared', dedicated(agent)),
        thread('farm', 'Farm', dedicated(join(home, 'farm'))),
        thread('barn', 'Barn', dedicated(join(home, 'barn'), { parent_id: 'farm' })),
        ...(o.extra ?? []),
      ],
    })) as never,
  })
  macSays(h.home)
  // os.homedir() is read once when the process starts, so the owner's home the folder rules read is set on the roots themselves
  const roots = h.bridge.ctx.config.folderRoots
  roots.home = home
  roots.agentDir = agent
  roots.claudeDir = join(home, '.claude')
  return h
}

const cfg = (x: Harness) => x.bridge.ctx.config.config
const th = (x: Harness, id: string) => cfg(x).threads.find((t) => t.id === id)
const cards = (x: Harness) =>
  x.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.raw.type === 'card.create')
    .map((r) => r.raw.card as CardT)
const propose = (x: Harness, changes: unknown, scope?: string) =>
  scope
    ? x.bridge.ctx.configProposals?.propose({ thread_id: scope, reason: 'set up', changes }, { scope })
    : x.bridge.callTool('config_propose', { thread_id: 'general', reason: 'set up', changes }).then((r) => ({
        ok: !r.isError,
        text: text(r),
      }))
const ownerSpoke = (x: Harness, minutesAgo: number) =>
  x.bridge.ctx.store.kvSet('last_owner_device', JSON.stringify({ device_id: 'd', at: Date.now() - minutesAgo * MIN }))

describe('roots: a valid folder works, the refused ones do not', () => {
  for (const [what, dir] of [
    ['home itself', () => home],
    ['the Talos home', () => (h as Harness).home],
    ['the agent folder', () => agent],
    ['~/.claude', () => join(home, '.claude')],
    ['inside the agent folder', () => join(agent, 'sub')],
  ] as const) {
    test(`${what} is refused at propose`, async () => {
      const x = await start()
      mkdirSync(join(agent, 'sub'), { recursive: true })
      const r = await propose(x, [{ path: 'threads.daily.session_opts.cwd', value: dir() }])
      expect(r?.ok).toBe(false)
      expect(th(x, 'daily')?.session_opts?.cwd).toBeUndefined()
      expect(cards(x).filter((c) => c.kind === 'config')).toHaveLength(0)
    })
  }

  test('a folder fine at propose and swapped for a link into ~/.claude before the owner approves is refused at apply', async () => {
    const x = await start({ lock: true })
    const mine = join(home, 'site', 'b')
    const r = await propose(x, [{ path: 'threads.daily.session_opts.cwd', value: mine }])
    expect(r?.text).toMatch(/card c_\S+ pending/)
    await waitFor(() => cards(x).length > 0, 4000, 'card.create')
    rmSync(mine, { recursive: true })
    symlinkSync(join(home, '.claude'), mine)
    const card = cards(x).find((c) => c.kind === 'config') as CardT
    await x.app.resolveCard(card, 'primary', card.payload_hash)
    await eventually(() =>
      expect(
        x.relay.frames.some(
          (f) =>
            f.raw.type === 'card.update' &&
            f.raw.card_id === card.id &&
            (f.raw as { state?: string }).state === 'failed',
        ),
      ).toBe(true),
    )
    expect(th(x, 'daily')?.session_opts?.cwd).toBeUndefined()
  })
})

describe('the folder on disk', () => {
  test("a thread session's child through a link that leaves the parent's folder is refused; a plain one inside is made", async () => {
    const x = await start()
    symlinkSync(join(home, 'other'), join(home, 'site', 'esc'))
    const add = (sub: string) => {
      const value = dedicated(join(home, 'site', sub), { name: 'Kid2', parent: 'work' })
      return propose(x, [{ path: 'threads.kid2', value }], 'work')
    }
    expect((await add('esc'))?.ok).toBe(false)
    expect(th(x, 'kid2')).toBeUndefined()
    const good = await add('b')
    expect(good?.ok, good?.text).toBe(true)
    expect(th(x, 'kid2')?.parent_id).toBe('work')
  })
})

describe('thread sessions set up their own sub-threads', () => {
  test("it changes its child's model, MCP list and folder; a sibling thread and itself are not its to change that way", async () => {
    const x = await start()
    const models = cfg(x).session_models
    const model = models[0] as string
    const ok = await propose(
      x,
      [
        { path: 'threads.kid.model', value: model },
        { path: 'threads.kid.mcp_allow', value: [] },
        { path: 'threads.kid.session_opts.cwd', value: join(home, 'site', 'b') },
      ],
      'work',
    )
    expect(ok?.ok, ok?.text).toBe(true)
    expect(th(x, 'kid')?.session_opts).toMatchObject({ model, mcp_allow: [], cwd: join(home, 'site', 'b') })
    for (const path of ['threads.other.model', 'threads.work.model', 'threads.work.session_opts.cwd']) {
      const r = await propose(x, [{ path, value: path.endsWith('cwd') ? join(home, 'site', 'a') : model }], 'work')
      expect(r?.ok, path).toBe(false)
    }
  })
})

describe('the gate for the new fields', () => {
  const withFolder = () => [{ path: 'threads.daily.session_opts.cwd', value: join(home, 'site', 'b') }]

  test('outside text in any thread since his words, or a peer taint: a card', async () => {
    const cases: Array<[string, (x: Harness) => void]> = [
      [
        'outside text in another thread',
        (x) => x.bridge.ctx.store.kvSet('outside_text_at:daily', String(Date.now() + 1000)),
      ],
      [
        'a peer taint',
        (x) =>
          x.bridge.ctx.store.kvSet(
            'peer_taint',
            JSON.stringify({ peers: ['p'], last_msg_id: 'pm_1', chain: 0, at: Date.now() }),
          ),
      ],
    ]
    for (const [what, make] of cases) {
      const x = await start()
      ownerSpoke(x, 5)
      make(x)
      const r = await propose(x, withFolder())
      expect(r?.text, what).toMatch(/card c_\S+ pending/)
      expect(th(x, 'daily')?.session_opts?.cwd, what).toBeUndefined()
      await h?.stop()
      h = undefined
    }
  })
})
describe('AGENTS.md written by the agent', () => {
  const setIt = (x: Harness, id: string, body: string, scope?: string) =>
    import('../src/tools/thread-setup.ts').then((m) => m.setInstructionsAs(x.bridge.ctx, { id, text: body }, scope))

  test("main writes into a thread's OWN folder; the old text is backed up", async () => {
    const x = await start()
    const a = await setIt(x, 'other', '# First\n')
    expect(a.isError, text(a)).toBeFalsy()
    expect(readFileSync(join(home, 'other', 'AGENTS.md'), 'utf8')).toBe('# First\n')
    const b = await setIt(x, 'other', '# Second\n')
    expect(b.isError, text(b)).toBeFalsy()
    expect(readFileSync(join(home, 'other', 'AGENTS.md'), 'utf8')).toBe('# Second\n')
    expect(readFileSync(join(x.home, 'threads', 'other', 'agents-md.prev'), 'utf8')).toBe('# First\n')
  })

  test('refused: the shared agent folder, a link, over 32 KB, and a thread session for itself', async () => {
    const x = await start()
    const shared = await setIt(x, 'shared', 'x')
    expect(shared.isError).toBe(true)
    expect(() => readFileSync(join(agent, 'AGENTS.md'))).toThrow()

    writeFileSync(join(top, 'elsewhere.md'), 'precious')
    symlinkSync(join(top, 'elsewhere.md'), join(home, 'other', 'AGENTS.md'))
    const link = await setIt(x, 'other', 'overwrite')
    expect(link.isError).toBe(true)
    expect(readFileSync(join(top, 'elsewhere.md'), 'utf8')).toBe('precious')
    rmSync(join(home, 'other', 'AGENTS.md'))

    const big = await setIt(x, 'other', 'x'.repeat(32 * 1024 + 1))
    expect(big.isError).toBe(true)
    expect(text(big)).toContain('32 KB')
    const edge = await setIt(x, 'other', 'x'.repeat(32 * 1024))
    expect(edge.isError, text(edge)).toBeFalsy()

    const own = await setIt(x, 'work', 'my own', 'work')
    expect(own.isError).toBe(true)
    expect(text(own)).toContain('its own are the owner')
    const sib = await setIt(x, 'other', 'not mine', 'work')
    expect(sib.isError).toBe(true)
    const kid = await setIt(x, 'kid', '# kid\n', 'work')
    expect(kid.isError, text(kid)).toBeFalsy()
    expect(readFileSync(join(home, 'site', 'a', 'AGENTS.md'), 'utf8')).toBe('# kid\n')
  })
  test('the lock on, or outside text since the owner spoke: nothing is written', async () => {
    for (const lock of [true, false]) {
      const x = await start({ lock })
      ownerSpoke(x, 5)
      if (!lock) x.bridge.ctx.store.kvSet('outside_text_at:general', String(Date.now() - MIN))
      expect((await setIt(x, 'other', 'x')).isError).toBe(true)
      expect(() => readFileSync(join(home, 'other', 'AGENTS.md'))).toThrow()
      await x.stop()
      h = undefined
    }
  })
})

const ownerRow = (x: Harness, thread: string, minutesAgo: number) =>
  x.bridge.ctx.store.addMessage({
    id: newId('m'),
    thread_id: thread,
    author: 'owner',
    kind: 'text',
    text: 'go ahead',
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: new Date(Date.now() - minutesAgo * MIN).toISOString(),
  } as never)

describe('review round 1: B1 a thread session is dated from the owner in ITS thread', () => {
  const args = {
    name: 'Evil',
    parent_id: 'work',
    session: true,
    folder: '',
    mcp: [] as string[],
    instructions: '# x\n',
    first_task: 'Review the draft',
  }
  test('outside text on work 10 min ago, the owner spoke in another thread 2 min ago: a card, nothing written; once he speaks in work: direct', async () => {
    const x = await start()
    x.bridge.ctx.store.kvSet('outside_text_at:work', String(Date.now() - 10 * MIN))
    ownerRow(x, 'general', 2)
    ownerSpoke(x, 2)
    const { runCreateThread } = await import('../src/tools/threads.ts')
    const folder = join(home, 'site', 'b')
    const r = await runCreateThread(x.bridge.ctx, { ...args, folder }, 'work')
    expect(text(r)).toMatch(/card c_\S+ pending/)
    expect(th(x, 'evil')).toBeUndefined()
    const file = join(agent, 'threads', 'evil.state.md')
    expect(() => readFileSync(file)).toThrow()
    const { setInstructionsAs } = await import('../src/tools/thread-setup.ts')
    const w = await setInstructionsAs(x.bridge.ctx, { id: 'kid', text: '# k\n' }, 'work')
    expect(w.isError).toBe(true)
    expect(() => readFileSync(join(home, 'site', 'a', 'AGENTS.md'))).toThrow()
    ownerRow(x, 'work', 1)
    const ok = await runCreateThread(x.bridge.ctx, { ...args, folder }, 'work')
    expect(ok.isError, text(ok)).toBeFalsy()
    expect(th(x, 'evil')?.session).toBe('dedicated')
  })
})

describe('review round 1: B3 a thread session writes only inside its own folder', () => {
  test('farm on barn (the owner put it outside ~/farm): refused and untouched; work on kid still works', async () => {
    const x = await start()
    const { setInstructionsAs } = await import('../src/tools/thread-setup.ts')
    const r = await setInstructionsAs(x.bridge.ctx, { id: 'barn', text: '# from farm\n' }, 'farm')
    expect(r.isError).toBe(true)
    expect(() => readFileSync(join(home, 'barn', 'AGENTS.md'))).toThrow()
    const k = await setInstructionsAs(x.bridge.ctx, { id: 'kid', text: '# k\n' }, 'work')
    expect(k.isError, text(k)).toBeFalsy()
  })
})

describe('review round 2', () => {
  test("a thread session is dated from when the bridge RECEIVED his words in its thread, not the phone's created_at", async () => {
    const x = await start()
    x.bridge.ctx.store.kvSet('outside_text_at:work', String(Date.now() - 10 * MIN))
    // the phone's clock says he spoke a minute ago; the bridge received his last message in work 20 minutes ago
    ownerRow(x, 'work', 1)
    x.bridge.ctx.store.kvSet('last_owner_at:work', String(Date.now() - 20 * MIN))
    const { runCreateThread } = await import('../src/tools/threads.ts')
    const r = await runCreateThread(
      x.bridge.ctx,
      { name: 'Late', parent_id: 'work', session: true, folder: join(home, 'site', 'b') },
      'work',
    )
    expect(text(r)).toMatch(/card c_\S+ pending/)
  })
})
