import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type FrameOf, MAX_FRAME_BYTES, MEMORY_FRAME_SLACK, newUlid, parseFrame } from '@talos-app/protocol'
import { fakeClock, mkFrame, t } from '@talos-app/testkit'
import { DeviceStore } from '../src/devices.ts'
import { readsFrames } from '../src/inbound-reads.ts'
import { nullLogger } from '../src/log.ts'
import { MemoryBrowser, POLL_MS } from '../src/memory/service.ts'
import { type Harness, startHarness, tempHome, waitFor } from './helpers.ts'

let h: Harness | undefined
const cleanup: string[] = []
afterEach(async () => {
  await h?.stop()
  h = undefined
  for (const d of cleanup.splice(0)) rmSync(d, { recursive: true, force: true })
})

const tmp = (p: string) => {
  const d = require('node:fs').mkdtempSync(join(tmpdir(), p))
  cleanup.push(d)
  return d as string
}
const put = (root: string, rel: string, body: string | Buffer = `# ${rel}\n`) => {
  const f = join(root, rel)
  mkdirSync(join(f, '..'), { recursive: true })
  writeFileSync(f, body)
}

/** A synthetic agent folder: a notes root with good notes, an excluded folder, a private folder and every denylist case. */
function makeAgent() {
  const agent = tmp('talos-mem-agent-')
  const n = join(agent, 'notes')
  put(
    n,
    'Overview.md',
    '---\ntitle: Project Overview\ntags: [a]\n---\n# Heading\nSee [[Launch checklist]], [[Secret plan]], [[Drafty]], [[Missing]] and [the plan](projects/example/plan.md).\n',
  )
  put(n, 'projects/example/plan.md', '# Plan\nShip the quarterly release on Friday.\n')
  put(n, 'projects/example/Launch checklist.md', '# Launch checklist\nBackups, banner, release notes.\n')
  put(n, 'drafts/Drafty.md', '# Drafty\nzzhidden draft\n')
  put(n, 'private/Secret plan.md', '# Secret plan\nzzhidden private\n')
  put(n, 'private/.talos-private', '')
  put(n, '.env', 'KEY=zzhidden\n')
  put(n, 'credentials.json', '{"zzhidden":1}\n')
  for (const f of ['a/.git/config', 'x.pem', 'prod.env', 'notes.sqlite']) put(n, f, 'zzhidden\n')
  put(n, 'a/readme.md', '# A readme\n')
  put(agent, 'outside.md', '# Outside\nzzhidden outside\n')
  symlinkSync(join(agent, 'outside.md'), join(n, 'escape.md'))
  return agent
}

const memJson = (agent: string, over: Record<string, unknown> = {}, rootOver: Record<string, unknown> = {}) => ({
  version: 1,
  enabled: true,
  agent_dir: agent,
  roots: [{ id: 'notes', label: 'Notes', path: 'notes', include: ['**/*'], exclude: ['drafts/**'], ...rootOver }],
  max_file_kb: 512,
  ...over,
})

async function start(agent: string, over: Record<string, unknown> = {}, rootOver: Record<string, unknown> = {}) {
  const home = tempHome()
  cleanup.push(home)
  writeFileSync(join(home, 'memory.json'), JSON.stringify(memJson(agent, over, rootOver)), { mode: 0o600 })
  h = await startHarness({ home })
  await settled()
  return h
}
const settled = async () => {
  const svc = h?.bridge.ctx.memory as unknown as MemoryBrowser | undefined
  await svc?.idle()
}

const RESP = {
  'memory.graph': 'memory.graph_result',
  'memory.tree': 'memory.listing',
  'memory.read': 'memory.file',
  'memory.search': 'memory.results',
} as const
type Q = keyof typeof RESP
/** Sends one signed read and returns the answer frame or the error frame. */
async function call(x: Harness, type: Q, fields: Record<string, unknown>) {
  const f = await x.app.sign({ ...mkFrame(type), request_id: newUlid(), ...fields })
  x.app.send(f)
  const find = () =>
    x.app.rec.frames.find(
      (r) =>
        r.direction === 'in' &&
        ((r.raw.type === RESP[type] && r.raw.request_id === f.request_id) ||
          (r.raw.type === 'error' && r.raw.ref === f.id)),
    )
  await waitFor(() => find() !== undefined, t(5000), `answer to ${type}`)
  return find()!.raw
}
const tree = (x: Harness, path = '', root: string | null = 'notes', cursor: string | null = null) =>
  call(x, 'memory.tree', { root_id: root, path, cursor })
const read = (x: Harness, path: string, offset = 0, root = 'notes') =>
  call(x, 'memory.read', { root_id: root, path, offset })
const search = (x: Harness, q: string, root_ids: string[] = []) =>
  call(x, 'memory.search', { q, root_ids, cursor: null, limit: 20 })
const wire = (raw: unknown) => Buffer.byteLength(JSON.stringify(raw), 'utf8')

describe('off', () => {
  test('no memory.json -> memory_off; enabled:false -> memory_off', async () => {
    h = await startHarness()
    expect((await tree(h)).code).toBe('memory_off')
    expect((await read(h, 'a.md')).code).toBe('memory_off')
    expect((await search(h, 'x')).code).toBe('memory_off')
    expect((h.bridge.ctx.memory as MemoryBrowser).enabled()).toBe(false)
    await h.stop()
    h = undefined
    await start(makeAgent(), { enabled: false })
    expect((await tree(h as unknown as Harness)).code).toBe('memory_off')
  })
})

describe('hidden paths', () => {
  const HIDDEN = [
    '.env',
    'a/.git/config',
    'x.pem',
    'prod.env',
    'credentials.json',
    'notes.sqlite',
    'private/Secret plan.md',
    'private/.talos-private',
    'drafts/Drafty.md', // exclude glob
    'escape.md', // symlink out of the root
  ]

  test('invisible in the tree, a direct read gets memory_not_found, and search never finds them', async () => {
    const x = await start(makeAgent())
    const paths = async (p = '') => ((await tree(x, p)).entries as { path: string }[]).map((e) => e.path)
    expect(await paths()).toEqual(['a', 'projects', 'Overview.md'])
    expect(await paths('a')).toEqual(['a/readme.md'])
    for (const p of HIDDEN) expect([p, (await read(x, p)).code]).toEqual([p, 'memory_not_found'])
    for (const p of ['private', 'drafts', 'a/.git']) expect((await tree(x, p)).code).toBe('memory_not_found')
    expect(await search(x, 'zzhidden')).toMatchObject({ type: 'memory.results', hits: [] })
    expect((await read(x, 'Overview.md')).type).toBe('memory.file')
    for (const bad of ['../outside.md', '/etc/passwd', 'a/../../outside.md'])
      expect((await read(x, bad)).code).toBe('bad_frame')
  })
})

describe('Memory during a pause', () => {
  const clock = fakeClock()
  let svc: MemoryBrowser
  let agent: string
  let home: string
  const configure = (exclude: string[]) => put(home, 'memory.json', JSON.stringify(memJson(agent, {}, { exclude })))
  const open = (extra = 0) => {
    agent = tmp('notes-')
    home = tmp('home-')
    put(agent, 'notes/a/one.md', '# Hidden title')
    put(agent, 'notes/two.md', '# Two\n[[one]]')
    for (let i = 0; i < extra; i++) put(agent, `notes/n${i}.md`)
    configure([])
    svc = new MemoryBrowser({ home, clock, log: nullLogger, switchOn: () => true, watch: false })
    let time = 0
    spyOn(performance, 'now').mockImplementation(() => (time += 10))
  }
  afterEach(() => {
    spyOn(performance, 'now').mockRestore()
    svc.stop()
  })
  test('a device revoked while the graph is paused gets no answer', async () => {
    open()
    const { deviceId, publicJwk } = await import('@talos-app/protocol').then((p) => p.createDeviceKey())
    const devices = new DeviceStore(join(home, 'devices.json'))
    const frame = { ...mkFrame('memory.graph'), device_id: deviceId, request_id: newUlid(), osig: '' }
    devices.pin({ id: deviceId, name: 'Phone', pubkey_jwk: publicJwk }, frame.ts)
    const transport = { sendEphemeral: mock() }
    const ctx = { devices, memory: svc, clock, transport }
    const answer = readsFrames.answerRead.call({ ctx } as never, frame)
    devices.revoke(deviceId, frame.ts)
    await answer
    expect(transport.sendEphemeral).not.toHaveBeenCalled()
  })
  test('a private marker added after the first visibility check hides names, titles and links', async () => {
    open()
    const page = svc.graph()
    await new Promise((done) => setImmediate(done))
    put(agent, 'notes/a/.talos-private', '')
    const first = await page
    expect(first).toMatchObject({ nodes: [{ p: 'two.md', t: 'Two' }], total_nodes: 1, edges: [] })
    expect(await svc.graph(undefined, first.stamp)).toMatchObject({ same: true, nodes: [], total_nodes: 0 })
    rmSync(join(agent, 'notes/a/.talos-private'))
    clock.advance(POLL_MS)
    await svc.idle()
    expect((await svc.graph(undefined, first.stamp)).edges).toEqual([[1, 0]])
  })
})

describe('frame caps', () => {
  test('a 192 KiB note full of quotes and newlines with 200 long links is chunked; the chunks equal the file and its sha256', async () => {
    const agent = tmp('talos-mem-chunk-')
    const links = Array.from({ length: 200 }, (_, i) => `[[${'L'.repeat(150)}${i}]]`).join(' ')
    let body = `# Big\n${links}\n`
    while (Buffer.byteLength(body) < 192 * 1024) body += '"q" \\ "\n"é 日本語 "\n'
    put(join(agent, 'notes'), 'big.md', body)
    const bytes = readFileSync(join(agent, 'notes/big.md'))
    const x = await start(agent, {}, { include: ['**/*.md'], exclude: [] })
    let offset = 0
    const parts: Buffer[] = []
    let chunks = 0
    for (;;) {
      const r = (await read(x, 'big.md', offset)) as FrameOf<'memory.file'>
      expect(r.type).toBe('memory.file')
      expect(parseFrame(r).ok).toBe(true)
      expect(wire(r)).toBeLessThanOrEqual(MAX_FRAME_BYTES - MEMORY_FRAME_SLACK)
      if (chunks === 0) expect(r.sha256).toBe(createHash('sha256').update(bytes).digest('hex'))
      parts.push(Buffer.from(r.text, 'utf8'))
      chunks++
      expect(r.offset).toBe(offset)
      if (r.next_offset === null) break
      expect(r.next_offset).toBeGreaterThan(offset)
      offset = r.next_offset
      expect(chunks).toBeLessThan(10)
    }
    expect(chunks).toBeGreaterThan(1)
    expect(Buffer.concat(parts).equals(bytes)).toBe(true)
  })
})
const refOf = (agent: string, path: string) => ({
  kind: 'memory',
  root_id: 'notes',
  path,
  sha256: createHash('sha256')
    .update(readFileSync(join(agent, 'notes', path)))
    .digest('hex'),
})

describe('refs ([Ask agent])', () => {
  test('a message with refs -> memory_path (absolute); after an edit -> memory_changed; a now-excluded note is dropped with the note', async () => {
    const agent = makeAgent()
    const x = await start(agent)
    const ref = refOf(agent, 'projects/example/plan.md')
    await x.app.sendMessage('general', 'what about this?', { refs: [ref] })
    await x.waitNotes(1)
    const meta = x.notes[0]?.meta as Record<string, string>
    expect(meta.memory_root).toBe('notes')
    expect(meta.memory_path).toBe(join(require('node:fs').realpathSync(agent), 'notes/projects/example/plan.md'))
    expect(meta.memory_changed).toBeUndefined()
    // edited since the owner opened it
    put(join(agent, 'notes'), 'projects/example/plan.md', '# Plan\nChanged underneath you.\n')
    await x.app.sendMessage('general', 'again', { refs: [ref] })
    await x.waitNotes(2)
    expect((x.notes[1]!.meta as unknown as Record<string, string>).memory_changed).toBe('true')
    // excluded after the fact
    writeFileSync(
      join(x.home, 'memory.json'),
      JSON.stringify(memJson(agent, {}, { exclude: ['drafts/**', 'projects/**'] })),
    )
    await x.app.sendMessage('general', 'and now', { refs: [ref] })
    await x.waitNotes(3)
    expect((x.notes[2]!.meta as unknown as Record<string, string>).memory_path).toBeUndefined()
    expect(x.notes[2]?.content).toContain("That note isn't shared anymore.")
  })
})

test('agent_dir may not be /, $HOME or the app home; roots may not leave the agent dir', async () => {
  const home = tempHome()
  cleanup.push(home)
  const { parseMemoryConfig } = await import('../src/memory/config.ts')
  const base = { version: 1, enabled: true, roots: [] }
  expect(parseMemoryConfig({ ...base, agent_dir: '/' }, home).ok).toBe(false)
  expect(parseMemoryConfig({ ...base, agent_dir: require('node:os').homedir() }, home).ok).toBe(false)
  expect(parseMemoryConfig({ ...base, agent_dir: home }, home).ok).toBe(false)
  const agent = makeAgent()
  const valid = (path: string) => parseMemoryConfig(memJson(agent, {}, { path }), home).ok
  symlinkSync(tmp('talos-mem-outside-'), join(agent, 'linked'))
  expect([valid('..'), valid('linked'), valid('notes')]).toEqual([false, false, true])
})
