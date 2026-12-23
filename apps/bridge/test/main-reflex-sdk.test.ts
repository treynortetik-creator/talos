// gate-reads: kit/hooks/* apps/bridge/src/supervisor/worker-allow.ts
// SDK Main and the name reflex: Main reads the owner's words through `read_inbound` (a fixed pointer line goes into its input), so
// that tool is where the owner's notes are pointed at, exactly as for a thread session. Real bridge (harness), the kit's own
// gazetteer builder over a made-up wiki, the kit's own reset hook run as a process. Names are made up.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { queueMainInbound } from '../src/main-inbound.ts'
import { forgetPointers, gazetteerPath } from '../src/memory/reflex.ts'
import { toolsFor } from '../src/tools/index.ts'
import { memoryNoteReadTool } from '../src/tools/memory-note-read.ts'
import { readInboundTool } from '../src/tools/read-inbound.ts'
import { type Harness, startHarness } from './helpers.ts'

const KIT = join(import.meta.dir, '..', '..', '..', 'kit')
const OWNER = 'Ask Ada Quillen and Grace Lindqvist about it'
const KEYS = ['XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'HOME', 'TALOS_MEMORY_REFLEX_OFF']
const saved: Record<string, string | undefined> = {}
let tmp = ''
let agent = ''
let gazFile = ''
let h: Harness
let ctx: Harness['bridge']['ctx']
let seq = 0

beforeAll(async () => {
  for (const k of KEYS) saved[k] = process.env[k]
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'main-reflex-')))
  agent = join(tmp, 'agent')
  cpSync(join(import.meta.dir, 'fixtures', 'reflex', 'agent'), agent, { recursive: true })
  mkdirSync(join(agent, 'hooks'))
  mkdirSync(join(agent, 'scripts'))
  for (const f of readdirSync(join(KIT, 'hooks')))
    if (f.endsWith('.py')) cpSync(join(KIT, 'hooks', f), join(agent, 'hooks', f))
  for (const f of ['wiki-gazetteer.py', '_agent_root.py']) cpSync(join(KIT, 'scripts', f), join(agent, 'scripts', f))
  writeFileSync(join(agent, '.talos-version'), '0\n')
  process.env.HOME = join(tmp, 'home')
  process.env.XDG_STATE_HOME = join(tmp, 'state')
  process.env.XDG_CONFIG_HOME = join(tmp, 'cfg')
  mkdirSync(process.env.HOME)
  const built = spawnSync('python3', [join(agent, 'scripts', 'wiki-gazetteer.py')], {
    cwd: agent,
    env: { ...process.env, CLAUDE_PROJECT_DIR: agent, PYTHONDONTWRITEBYTECODE: '1' },
    encoding: 'utf8',
  })
  if (built.status !== 0) throw new Error(`gazetteer build failed: ${built.stdout}${built.stderr}`)
  gazFile = gazetteerPath(agent, process.env)
  h = await startHarness()
  ctx = h.bridge.ctx
})
afterAll(async () => {
  await h?.stop()
  for (const k of KEYS)
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  rmSync(tmp, { recursive: true, force: true })
})
beforeEach(async () => {
  ctx.env.mainSdk = true
  writeFileSync(
    join(h.home, 'memory.json'),
    JSON.stringify({
      version: 1,
      enabled: true,
      agent_dir: agent,
      roots: [{ id: 'wiki', label: 'Wiki', path: 'wiki' }],
      max_file_kb: 512,
    }),
    { mode: 0o600 },
  )
  // nothing left over from the test before: its unacknowledged batch is acknowledged away, then the lists are forgotten
  await read((await read()).batch_id)
  forgetPointers(ctx)
})
afterEach(() => {
  ctx.env.mainSdk = false
  delete process.env.TALOS_MEMORY_REFLEX_OFF
  rmSync(join(gazFile, '..', 'memory-reflex.off'), { force: true })
  ctx.config.update((c) => ({ ...c, dev: { ...c.dev, note_lookup: true } }))
})

type Out = { messages: Array<{ content: string; notes?: Array<{ path: string }> }>; batch_id?: string }
const queue = (content: string, meta: Record<string, string> = {}) =>
  queueMainInbound(
    ctx.store.db,
    h.home,
    { content, meta: { thread_id: 'main', kind: 'text', trust: 'owner', message_id: `m_${++seq}`, ...meta } },
    Date.now(),
  )
const read = async (ack?: string): Promise<Out> => {
  const r = (await readInboundTool.handler(ctx, ack ? { ack_batch: ack } : {})) as { content: Array<{ text?: string }> }
  return JSON.parse(r.content.map((c) => c.text ?? '').join(''))
}
/** One owner message through Main's read, acknowledged so the next read is a fresh batch. */
const once = async (content = OWNER, meta: Record<string, string> = {}) => {
  queue(content, meta)
  const out = await read()
  await read(out.batch_id)
  return out.messages.at(-1)
}

describe('SDK Main read_inbound: pointers to the notes an owner message names', () => {
  test('an owner text naming two notes returns them beside the message', async () => {
    const m = await once()
    expect(m?.content).toBe(OWNER)
    expect(m?.notes?.map((n) => n.path).sort()).toEqual(['people/ada-quillen.md', 'people/grace-lindqvist.md'])
  })
  test('dev.note_lookup off gives no notes; on again gives them', async () => {
    ctx.config.update((c) => ({ ...c, dev: { ...c.dev, note_lookup: false } }))
    expect((await once())?.notes).toBeUndefined()
    ctx.config.update((c) => ({ ...c, dev: { ...c.dev, note_lookup: true } }))
    expect((await once())?.notes).toHaveLength(2)
  })
})

describe('SDK Main reads a pointed note', () => {
  const names = (env: Parameters<typeof toolsFor>[0]) => toolsFor(env).map((t) => t.name)
  const base = { scheduler: 'auto' as const }
  test('memory_note_read is offered to SDK Main and to threads, not to Main in a terminal', () => {
    expect(names({ ...base, mainSdk: true })).toContain('memory_note_read')
    expect(names({ ...base, workerThread: 'trip' })).toContain('memory_note_read')
    expect(names({ ...base })).not.toContain('memory_note_read')
  })
  test('it is not pre-allowed: Main reads the note under its own permission mode, as a thread does', () => {
    const allowed = readFileSync(join(import.meta.dir, '..', 'src', 'supervisor', 'worker-allow.ts'), 'utf8')
    expect(allowed).not.toContain('memory_note_read')
  })
  test('a pointer Main was given opens through the tool; one outside the roots is "not found"', async () => {
    const m = await once()
    const ada = m?.notes?.find((n) => n.path === 'people/ada-quillen.md') as { root: string; path: string }
    const text = async (root: string, path: string) =>
      ((await memoryNoteReadTool.handler(ctx, { root, path })) as { content: Array<{ text?: string }> }).content
        .map((c) => c.text ?? '')
        .join('')
    expect(await text(ada.root, ada.path)).toContain('Ada Quillen')
    expect(await text('wiki', '../outside.md')).toBe('not found')
    process.env.TALOS_MEMORY_REFLEX_OFF = '1'
    ctx.config.update((c) => ({ ...c, memory_browser: false }))
    try {
      expect(await text(ada.root, ada.path)).toBe('not found')
    } finally {
      ctx.config.update((c) => ({ ...c, memory_browser: true }))
    }
  })
})
