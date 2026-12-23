// gate-reads: kit/hooks/*
// Issue 2057, step 3: the notes reflex on all four paths, on an agent folder where the kit never built a name index and the notes
// sit in a memory root named in Talos (not in the kit's wiki/ folder): Main in a terminal, Main on the SDK, a thread's terminal
// session, a thread's SDK session. Where the kit hook and the bridge both look at one message, the owner gets one set of pointers.
// Real bridge (harness), the kit's own hook run as a process. Names are made up.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { queueMainInbound } from '../src/main-inbound.ts'
import { installMemory } from '../src/memory/install.ts'
import {
  forgetIndexState,
  forgetPointers,
  gazetteerPath,
  loadGazetteer,
  lookupNotes,
  refreshIndex,
} from '../src/memory/reflex.ts'
import { readInboundTool } from '../src/tools/read-inbound.ts'
import { WorkerStore } from '../src/worker/store.ts'
import { type Harness, startHarness } from './helpers.ts'

const KIT = join(import.meta.dir, '..', '..', '..', 'kit')
const KEYS = ['XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'HOME', 'TALOS_MEMORY_REFLEX_OFF']
const saved: Record<string, string | undefined> = {}
const MESSAGE = 'Please ask Ada Quill about the launch'
const NOTE = 'notes/people/ada-quill.md'
let tmp = ''
let agent = ''
let stateDir = ''
let h: Harness
let ctx: Harness['bridge']['ctx']
let seq = 0

beforeAll(async () => {
  for (const k of KEYS) saved[k] = process.env[k]
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'reflex-paths-')))
  agent = join(tmp, 'agent')
  mkdirSync(join(agent, 'notes', 'people'), { recursive: true })
  writeFileSync(
    join(agent, NOTE),
    '---\ntitle: Ada Quill\ntype: person\ndescription: Designer at Fenwick Labs\n---\n\n# Ada Quill\n\nOwns the brand refresh.\n',
  )
  // the kit's hooks are in the folder (a terminal session runs them) but NOT its name-index builder: nothing builds gazetteer.json
  mkdirSync(join(agent, 'hooks'))
  for (const f of readdirSync(join(KIT, 'hooks')))
    if (f.endsWith('.py')) cpSync(join(KIT, 'hooks', f), join(agent, 'hooks', f))
  writeFileSync(join(agent, '.talos-version'), '0\n')
  process.env.HOME = join(tmp, 'home')
  process.env.XDG_STATE_HOME = join(tmp, 'state')
  process.env.XDG_CONFIG_HOME = join(tmp, 'cfg')
  mkdirSync(process.env.HOME)
  stateDir = join(gazetteerPath(agent, process.env), '..')
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
        },
        {
          id: 'main',
          name: 'Main',
          kind: 'fixed',
          order: 6,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  ctx = h.bridge.ctx
})
afterAll(async () => {
  await h?.stop()
  for (const k of KEYS)
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  rmSync(tmp, { recursive: true, force: true })
})
beforeEach(() => {
  writeFileSync(
    join(h.home, 'memory.json'),
    JSON.stringify({
      version: 1,
      enabled: true,
      agent_dir: agent,
      roots: [{ id: 'notes', label: 'Notes', path: 'notes' }],
      max_file_kb: 512,
    }),
    { mode: 0o600 },
  )
  rmSync(stateDir, { recursive: true, force: true })
  forgetIndexState()
  forgetPointers(ctx)
})
afterEach(() => {
  ctx.env.mainSdk = false
})

/** The kit's UserPromptSubmit hook, run as a process the way a terminal session runs it. `env` picks Main, a thread or SDK Main. */
function hook(prompt: string, env: Record<string, string>, session = `s${++seq}`): string {
  const clean = { ...process.env } as Record<string, string | undefined>
  for (const k of Object.keys(clean)) if (/^(TALOS_(SESSION_ROLE|APP_WORKER|APP_MAIN)|CLAUDE)/.test(k)) delete clean[k]
  const r = spawnSync('python3', [join(agent, 'hooks', 'memory-reflex.py')], {
    input: JSON.stringify({ session_id: session, prompt, hook_event_name: 'UserPromptSubmit' }),
    env: { ...clean, CLAUDE_PROJECT_DIR: agent, PYTHONDONTWRITEBYTECODE: '1', ...env },
    encoding: 'utf8',
  })
  expect(r.status).toBe(0)
  return r.stdout
}
const pointed = (out: string) => out.includes('ada-quill.md')

describe('all four paths find a person by name with no kit builder', () => {
  test('Main on the SDK: read_inbound returns the note beside the owner message', async () => {
    ctx.env.mainSdk = true
    expect(existsSync(gazetteerPath(agent, process.env))).toBe(false)
    queueMainInbound(
      ctx.store.db,
      h.home,
      { content: MESSAGE, meta: { thread_id: 'main', kind: 'text', trust: 'owner', message_id: `m_${++seq}` } },
      Date.now(),
    )
    const r = (await readInboundTool.handler(ctx, {})) as { content: Array<{ text?: string }> }
    const out = JSON.parse(r.content.map((c) => c.text ?? '').join('')) as {
      messages: Array<{ notes?: Array<{ path: string }> }>
    }
    expect(out.messages[0]?.notes?.map((n) => n.path)).toEqual(['people/ada-quill.md'])
  })
  test("a thread's SDK session: read_inbound for the thread returns the note beside the owner message", async () => {
    const id = `m_${++seq}`
    new WorkerStore(ctx.store.db).addRoute({
      message_id: id,
      thread_id: 'trip',
      notification: { content: MESSAGE, meta: { thread_id: 'trip', kind: 'text', trust: 'owner', message_id: id } },
      woke_at: Date.now(),
      deadline_at: Date.now() + 600_000,
      cold: false,
    } as never)
    const worker = { ...ctx, worker: { thread: 'trip' } } as typeof ctx
    const r = (await readInboundTool.handler(worker, {})) as { content: Array<{ text?: string }> }
    const out = JSON.parse(r.content.map((c) => c.text ?? '').join('')) as {
      messages: Array<{ notes?: Array<{ path: string }> }>
    }
    expect(out.messages[0]?.notes?.map((n) => n.path)).toEqual(['people/ada-quill.md'])
  })
  test('Main in a terminal: the bridge has built the index at start, so the kit hook points at the note', () => {
    refreshIndex(ctx) // what the bridge does at start and on its timer
    expect(pointed(hook(MESSAGE, {}))).toBe(true)
  })
})

describe('where the hook and the bridge both look at a message: one set of pointers', () => {
  const thread = { TALOS_SESSION_ROLE: 'worker', TALOS_APP_WORKER_THREAD: 'trip' }
  test('the hook first, then the bridge for the same thread: the bridge adds nothing', () => {
    refreshIndex(ctx)
    expect(pointed(hook(MESSAGE, thread))).toBe(true)
    expect(lookupNotes(ctx, MESSAGE, 'trip')).toEqual([])
  })
  test('the bridge first, then the hook for the same thread: the hook adds nothing', () => {
    expect(lookupNotes(ctx, MESSAGE, 'trip')).toHaveLength(1)
    expect(hook(MESSAGE, thread)).toBe('')
  })
})

describe('a thread whose id is `main` and SDK Main: two lists, two switches', () => {
  const read = async (c: typeof ctx, args: Record<string, string> = {}) => {
    const r = (await readInboundTool.handler(c, args)) as { content: Array<{ text?: string }> }
    const out = JSON.parse(r.content.map((x) => x.text ?? '').join('')) as {
      messages: Array<{ notes?: unknown[] }>
      batch_id?: string
    }
    return { notes: out.messages.at(-1)?.notes?.length ?? 0, batch: out.batch_id }
  }
  /** SDK Main has nothing unread: a batch it was given is acknowledged. */
  const settle = async (batch: string | undefined) => {
    if (batch) await read(ctx, { ack_batch: batch })
  }
  beforeEach(async () => {
    ctx.env.mainSdk = true
    await settle((await read(ctx)).batch) // a batch an earlier test left
    forgetPointers(ctx)
  })
  /** One owner message read by SDK Main: how many notes it was pointed at. */
  const asMain = async () => {
    const meta = { thread_id: 'general', kind: 'text', trust: 'owner', message_id: `m_${++seq}` }
    queueMainInbound(ctx.store.db, h.home, { content: MESSAGE, meta }, Date.now())
    const got = await read(ctx)
    await settle(got.batch)
    return got.notes
  }
  /** One owner message read by the session of the thread `main`. */
  const asThread = async () => {
    const id = `m_${++seq}`
    new WorkerStore(ctx.store.db).addRoute({
      message_id: id,
      thread_id: 'main',
      notification: { content: MESSAGE, meta: { thread_id: 'main', kind: 'text', trust: 'owner', message_id: id } },
      woke_at: Date.now(),
      deadline_at: Date.now() + 600_000,
      cold: false,
    } as never)
    return (await read({ ...ctx, worker: { thread: 'main' } } as typeof ctx)).notes
  }

  test("the thread's memory switch turns off its own notes, not Main's, and the index is still built", async () => {
    const memory = (on: boolean) =>
      ctx.config.update((c) => ({
        ...c,
        threads: c.threads.map((x) =>
          x.id === 'main' ? ({ ...x, session_opts: { ...x.session_opts, memory: on } } as typeof x) : x,
        ),
      }))
    memory(false)
    try {
      refreshIndex(ctx)
      expect(existsSync(gazetteerPath(agent, process.env))).toBe(true)
      expect(await asThread()).toBe(0)
      expect(await asMain()).toBe(1)
    } finally {
      memory(true)
    }
  })
})

describe('an update from 0.1.35, Main and threads on the SDK only', () => {
  /** What 0.1.35's kit builder wrote: the same file as today's but with no `format` key (the bridge of that release read it as it was). */
  const oldIndex = () => ({
    version: 1,
    built: '2026-12-01T09:00:00',
    notes: [{ p: NOTE, t: 'Ada Quill', d: 'Designer at Fenwick Labs', ty: 'person', e: 1, pe: 1 }],
    alias: {},
    title: { 'ada quill': [0] },
    surname: { quill: [0] },
    given: { ada: [0] },
    ordinary: [],
    caps: [],
    ignore: ['claude', 'claude code', 'me', 'talos'],
    skipped: { status: 0, confidential: 0, sensitive: 0, untitled: 0 },
  })
  test('the old file is in the state folder, no hook ever runs again, the bridge starts: the first message naming a person gets the pointer', async () => {
    const file = gazetteerPath(agent, process.env)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, JSON.stringify(oldIndex()))
    // the 624a050b7 bridge refused this file and never rebuilt it: every lookup was empty
    expect(loadGazetteer(file)).toBeNull()
    ctx.env.mainSdk = true
    const stop = installMemory(ctx, { watch: false }) // the new bridge starts
    try {
      queueMainInbound(
        ctx.store.db,
        h.home,
        { content: MESSAGE, meta: { thread_id: 'main', kind: 'text', trust: 'owner', message_id: `m_${++seq}` } },
        Date.now(),
      )
      const r = (await readInboundTool.handler(ctx, {})) as { content: Array<{ text?: string }> }
      const out = JSON.parse(r.content.map((c) => c.text ?? '').join('')) as {
        messages: Array<{ notes?: Array<{ path: string }> }>
      }
      expect(out.messages[0]?.notes?.map((n) => n.path)).toEqual(['people/ada-quill.md'])
      expect(loadGazetteer(file)).not.toBeNull() // and the file is now one the bridge reads (format 3)
    } finally {
      stop()
    }
  })
})
