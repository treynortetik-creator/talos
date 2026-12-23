/* biome-ignore-all lint/suspicious/noExplicitAny: frames are untyped JSON */
// WP-V5 acceptance, bridge part (docs/V2-FEATURES.md V5.4). Real bridge (live, in process) + FakeRelay + FakeApp on a
// synthetic agent folder made in a temp dir. Nothing here reads a real notes folder.

import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_FRAME_BYTES, MEMORY_FRAME_SLACK, MEMORY_LINKS_MAX_BYTES, newUlid, parseFrame } from '@talos-app/protocol'
import { fakeClock, mkFrame, t } from '@talos-app/testkit'
import { ConfigFile } from '../src/config-file.ts'
import { nullLogger } from '../src/log.ts'
import { cmdMemory } from '../src/memory/cli.ts'
import { memoryIndexPath } from '../src/memory/config.ts'
import { MemoryBrowser, WATCH_DEBOUNCE_MS } from '../src/memory/service.ts'
import { type Harness, startHarness, tempHome, waitFor } from './helpers.ts'

let h: Harness | undefined
const cleanup: string[] = []
afterEach(async () => {
  await h?.stop()
  h = undefined
  delete process.env.TALOS_APP_MEMORY_WATCH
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
  put(n, 'a/.git/config', 'zzhidden\n')
  put(n, 'x.pem', 'zzhidden\n')
  put(n, 'prod.env', 'zzhidden\n')
  put(n, 'credentials.json', '{"zzhidden":1}\n')
  put(n, 'notes.sqlite', 'zzhidden\n')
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
  return (find() as { raw: Record<string, any> }).raw
}
const tree = (x: Harness, path = '', root: string | null = 'notes', cursor: string | null = null) =>
  call(x, 'memory.tree', { root_id: root, path, cursor })
const read = (x: Harness, path: string, offset = 0, root = 'notes') =>
  call(x, 'memory.read', { root_id: root, path, offset })
const search = (x: Harness, q: string, root_ids: string[] = []) =>
  call(x, 'memory.search', { q, root_ids, cursor: null, limit: 20 })
const wire = (raw: unknown) => Buffer.byteLength(JSON.stringify(raw), 'utf8')

// ---- off ----------------------------------------------------------------------------------------------------------

describe('off', () => {
  test('no memory.json -> memory_off; enabled:false -> memory_off', async () => {
    h = await startHarness()
    expect((await tree(h)).code).toBe('memory_off')
    expect((await read(h, 'a.md')).code).toBe('memory_off')
    expect((await search(h, 'x')).code).toBe('memory_off')
    expect((h.bridge.ctx.memory as MemoryBrowser).enabled()).toBe(false)
    await h.stop()
    h = undefined
    const agent = makeAgent()
    await start(agent, { enabled: false })
    expect((await tree(h as unknown as Harness)).code).toBe('memory_off')
  })

  test('the phone can switch it off; `memory on` at the Mac restores it', async () => {
    const agent = makeAgent()
    const x = await start(agent)
    expect((await tree(x)).type).toBe('memory.listing')
    const cfg = x.bridge.ctx.config
    const r = cfg.applyPatch(cfg.config.rev, { memory_browser: false })
    expect(r.ok).toBe(true)
    expect((await tree(x)).code).toBe('memory_off')
    const lines: string[] = []
    const code = await cmdMemory(x.bridge.ctx.env, ['on'], { out: (l) => lines.push(l), err: (l) => lines.push(l) })
    expect(code).toBe(0)
    // the bridge's config poll picks up the CLI's write
    await waitFor(
      () => x.bridge.ctx.config.reloadIfChanged() || x.bridge.ctx.config.config.memory_browser,
      t(5000),
      'config reload',
    )
    expect(x.bridge.ctx.config.config.memory_browser).toBe(true)
    expect((await tree(x)).type).toBe('memory.listing')
  })
})

// ---- hidden paths -------------------------------------------------------------------------------------------------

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
    const top = await tree(x)
    const names = top.entries.map((e: any) => e.name)
    expect(names).toEqual(['a', 'projects', 'Overview.md'])
    const all: string[] = []
    const walk = async (p: string) => {
      const t = await tree(x, p)
      for (const e of t.entries) {
        all.push(e.path)
        if (e.type === 'dir') await walk(e.path)
      }
    }
    await walk('')
    expect(all.sort()).toEqual(
      [
        'Overview.md',
        'a',
        'a/readme.md',
        'projects',
        'projects/example',
        'projects/example/Launch checklist.md',
        'projects/example/plan.md',
      ].sort(),
    )
    for (const p of HIDDEN) {
      const r = await read(x, p)
      expect([p, r.code]).toEqual([p, 'memory_not_found'])
    }
    expect((await tree(x, 'private')).code).toBe('memory_not_found')
    expect((await tree(x, 'drafts')).code).toBe('memory_not_found')
    expect((await tree(x, 'a/.git')).code).toBe('memory_not_found')
    const hits = await search(x, 'zzhidden')
    expect(hits.type).toBe('memory.results')
    expect(hits.hits).toEqual([])
    expect((await read(x, 'Overview.md')).type).toBe('memory.file')
  })

  test('../x and absolute paths fail the schema before they reach the service', async () => {
    const x = await start(makeAgent())
    for (const bad of ['../outside.md', '/etc/passwd', 'a/../../outside.md']) {
      const f = await x.app.sign({
        ...mkFrame('memory.read'),
        request_id: newUlid(),
        root_id: 'notes',
        path: bad,
        offset: 0,
      })
      x.app.send(f)
      await waitFor(
        () => x.app.rec.frames.some((r) => r.direction === 'in' && r.raw.type === 'error' && r.raw.ref === f.id),
        t(5000),
        bad,
      )
      const err = x.app.rec.frames.find((r) => r.direction === 'in' && r.raw.type === 'error' && r.raw.ref === f.id)
      expect(err?.raw.code).toBe('bad_frame')
    }
  })

  test('a .talos-private file in the ROOT hides the whole root; the exclude glob applies to the tree, read and search', async () => {
    const agent = makeAgent()
    put(join(agent, 'notes'), '.talos-private', '')
    const x = await start(agent)
    expect((await tree(x)).entries).toEqual([])
    expect((await read(x, 'Overview.md')).code).toBe('memory_not_found')
    expect((await search(x, 'quarterly')).hits).toEqual([])
  })

  test('a file that becomes private after it was indexed is gone from reads and search at once', async () => {
    const agent = makeAgent()
    const x = await start(agent)
    expect((await search(x, 'quarterly')).hits.length).toBe(1)
    put(join(agent, 'notes/projects/example'), '.talos-private', '')
    expect((await read(x, 'projects/example/plan.md')).code).toBe('memory_not_found')
    expect((await search(x, 'quarterly')).hits).toEqual([])
    expect((await tree(x, 'projects/example')).code).toBe('memory_not_found')
  })
})

// ---- frame caps ---------------------------------------------------------------------------------------------------

describe('frame caps', () => {
  const CAP = MAX_FRAME_BYTES - MEMORY_FRAME_SLACK + MEMORY_FRAME_SLACK // never over MAX_FRAME_BYTES on the wire

  test('a 192 KiB note full of quotes and newlines with 200 long links is chunked; the chunks equal the file and its sha256', async () => {
    const agent = tmp('talos-mem-chunk-')
    const links = Array.from({ length: 200 }, (_, i) => `[[${'L'.repeat(150)}${i}]]`).join(' ')
    let body = `# Big\n${links}\n`
    while (Buffer.byteLength(body) < 192 * 1024) body += '"q" \\ "\n"é 日本語 "\n'
    body = body.slice(0, body.length)
    put(join(agent, 'notes'), 'big.md', body)
    const bytes = readFileSync(join(agent, 'notes/big.md'))
    const x = await start(agent, {}, { include: ['**/*.md'], exclude: [] })
    let offset = 0
    const parts: Buffer[] = []
    let first: any
    let chunks = 0
    for (;;) {
      const r = await read(x, 'big.md', offset)
      expect(r.type).toBe('memory.file')
      expect(parseFrame(r).ok).toBe(true)
      expect(wire(r)).toBeLessThanOrEqual(MAX_FRAME_BYTES - MEMORY_FRAME_SLACK)
      if (chunks === 0) first = r
      else expect(r.links).toBeUndefined()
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
    expect(first.sha256).toBe(createHash('sha256').update(bytes).digest('hex'))
    expect(first.size).toBe(bytes.length)
    expect(first.links.length).toBeGreaterThan(0)
    expect(JSON.stringify(first.links).length).toBeLessThanOrEqual(MEMORY_LINKS_MAX_BYTES + 64)
    void CAP
  })
})

// ---- links --------------------------------------------------------------------------------------------------------

describe('links', () => {
  test('[[Overview]] resolves; a link to an excluded or private note is path:null, exactly like a missing one', async () => {
    const x = await start(makeAgent())
    const r = await read(x, 'Overview.md')
    const by = (t: string) => r.links.find((l: any) => l.text === t)
    expect(by('Launch checklist')).toEqual({
      text: 'Launch checklist',
      root_id: 'notes',
      path: 'projects/example/Launch checklist.md',
    })
    expect(by('Secret plan')).toEqual({ text: 'Secret plan', root_id: null, path: null })
    expect(by('Drafty')).toEqual({ text: 'Drafty', root_id: null, path: null })
    expect(by('Missing')).toEqual({ text: 'Missing', root_id: null, path: null })
    expect(by('the plan')).toEqual({ text: 'the plan', root_id: 'notes', path: 'projects/example/plan.md' })
    // a note that links back to Overview
    put(
      join((x.bridge.ctx.memory as any).cfg.agent_dir, 'notes/a'),
      'back.md',
      'Back to [[Overview]] and [[overview|home]].\n',
    )
    const b = await read(x, 'a/back.md')
    expect(b.links.map((l: any) => [l.text, l.path])).toEqual([
      ['Overview', 'Overview.md'],
      ['home', 'Overview.md'],
    ])
  })
})

// ---- search + freshness -------------------------------------------------------------------------------------------

describe('search and freshness', () => {
  test('search finds titles and bodies, marks offsets into the snippet, and the root filter works', async () => {
    const x = await start(makeAgent())
    const r = await search(x, 'quarterly release')
    expect(r.hits.length).toBe(1)
    const hit = r.hits[0]
    expect(hit.path).toBe('projects/example/plan.md')
    expect(hit.title).toBe('Plan')
    expect(hit.marks.length).toBeGreaterThan(0)
    for (const [a, b] of hit.marks) expect(hit.snippet.slice(a, b).toLowerCase()).toMatch(/quarterly|release/)
    expect((await search(x, 'quarterly', ['nope'])).hits).toEqual([])
    expect((await search(x, '"unclosed')).type).toBe('memory.results')
    expect((await search(x, 'NEAR(a b) OR *')).type).toBe('memory.results')
    expect((await search(x, 'overview')).hits[0].title).toBe('Project Overview')
  })

  test(
    'a new file becomes searchable by itself while the watch is on (no rescan is asked for)',
    async () => {
      // docs/V2-FEATURES.md promises "a new file is searchable within 3 s": the watcher waits this long after the last change
      // before it rescans. The wait runs on a fake clock here, so only the OS's own file event is waited for in real time.
      expect(WATCH_DEBOUNCE_MS).toBeLessThan(3000)
      const agent = makeAgent()
      const home = tempHome()
      cleanup.push(home)
      writeFileSync(join(home, 'memory.json'), JSON.stringify(memJson(agent)))
      const clock = fakeClock()
      const svc = new MemoryBrowser({ home, clock, log: nullLogger, switchOn: () => true })
      try {
        await svc.idle()
        const q = (s: string) =>
          svc.search({
            ...mkFrame('memory.search'),
            request_id: newUlid(),
            q: s,
            root_ids: [],
            cursor: null,
            limit: 10,
          } as any)
        // The watch has started when the OS reports a first change: macOS can miss a write made just as a watch opens (2 in 60
        // here), so a canary is written until one is seen. Only then is the file this test is about written, once.
        clock.advance(WATCH_DEBOUNCE_MS) // the catch-up pass the service runs once the watch is open
        await svc.idle()
        const idle = clock.pending // recurring timers
        let live = false
        for (let i = 0; i < 20 && !live; i++) {
          put(join(agent, 'notes'), 'canary.md', `# Canary ${i}\n`)
          live = await waitFor(() => clock.pending > idle, 1000, 'the watch to report a change').then(
            () => true,
            () => false,
          )
        }
        expect(live).toBe(true)
        clock.advance(WATCH_DEBOUNCE_MS)
        await svc.idle()
        expect((await q('zebrafish')).hits).toEqual([])
        const before = clock.pending
        // the watcher reports it (a hang cap only: how fast the OS is, is not claimed). A busy fseventsd can drop or delay one
        // write's event (CI Mac, 2026-11-16: no event in 30 s, twice), so the same file is written again, as the canary is.
        let seen = false
        for (let i = 0; i < 5 && !seen; i++) {
          put(join(agent, 'notes'), 'fresh.md', `# Fresh\nzebrafish migration\n${'\n'.repeat(i)}`)
          seen = await waitFor(() => clock.pending > before, 10_000, 'the watch to report the new file').then(
            () => true,
            () => false,
          )
        }
        expect(seen).toBe(true)
        clock.advance(WATCH_DEBOUNCE_MS)
        await svc.idle()
        expect((await q('zebrafish')).hits.length).toBe(1) // found in WATCH_DEBOUNCE_MS, long before the 5-minute poll
      } finally {
        svc.stop()
        expect(clock.pending).toBe(0)
      }
    },
    t(90_000), // five writes of 10 s at most, after the canary's
  )
})

// ---- refs ---------------------------------------------------------------------------------------------------------

describe('refs ([Ask agent])', () => {
  const sha = (agent: string, rel: string) =>
    createHash('sha256')
      .update(readFileSync(join(agent, 'notes', rel)))
      .digest('hex')
  const refOf = (agent: string, rel: string) => ({
    kind: 'memory',
    root_id: 'notes',
    path: rel,
    sha256: sha(agent, rel),
  })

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
    expect(x.notes[2]?.content).toContain("That note isn't shared any more.")
  })

  test('a ref to a hidden note (private, .env) is dropped, never read', async () => {
    const agent = makeAgent()
    const x = await start(agent)
    for (const [i, rel] of ['private/Secret plan.md', '.env', '../outside.md'].entries()) {
      if (rel.startsWith('..')) continue
      await x.app.sendMessage('general', `try ${i}`, {
        refs: [{ kind: 'memory', root_id: 'notes', path: rel, sha256: 'a'.repeat(64) }],
      })
    }
    await x.waitNotes(2)
    for (const n of x.notes.slice(0, 2)) {
      expect((n.meta as Record<string, string>).memory_path).toBeUndefined()
      expect(n.content).toContain("That note isn't shared any more.")
    }
  })
})

// ---- read-only ----------------------------------------------------------------------------------------------------

function hashDir(dir: string): string {
  const hash = createHash('sha256')
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name)
      const st = statSync(p)
      hash.update(`${p}\0${st.mtimeMs}\0${st.size}\0`)
      if (st.isDirectory()) walk(p)
      else hash.update(readFileSync(p))
    }
  }
  walk(dir)
  return hash.digest('hex')
}

describe('no writes', () => {
  test("the agent dir's hash (names, sizes, mtimes, bytes) is unchanged after listing, reading, searching and refs", async () => {
    const agent = makeAgent()
    const before = hashDir(agent)
    const x = await start(agent)
    await tree(x)
    await tree(x, 'projects/example')
    await read(x, 'Overview.md')
    await search(x, 'release')
    await x.app.sendMessage('general', 'ref', { refs: [refOf2(agent)] })
    await x.waitNotes(1)
    expect(hashDir(agent)).toBe(before)
    // the index lives in the app home, not the agent dir
    expect(existsSync(join(x.home, 'memory-index.sqlite'))).toBe(true)
  })
  function refOf2(agent: string) {
    return {
      kind: 'memory',
      root_id: 'notes',
      path: 'Overview.md',
      sha256: createHash('sha256')
        .update(readFileSync(join(agent, 'notes/Overview.md')))
        .digest('hex'),
    }
  }
})

// ---- CLI ----------------------------------------------------------------------------------------------------------

describe('memory CLI', () => {
  const env = (home: string) => ({ home }) as any

  test('init asks per folder, then per subfolder, shows the hits, writes memory.json (0600) and turns both switches on', async () => {
    const agent = makeAgent()
    put(agent, 'other/x.md', 'x')
    const home = tempHome()
    cleanup.push(home)
    h = await startHarness({ home, startBridge: false })
    const answers = ['y', 'drafts, projects', 'n', 'y'] // notes: yes; exclude; other: no; write: yes
    const asked: string[] = []
    const out: string[] = []
    const code = await cmdMemory(h.bridge.ctx.env, ['init', '--agent-dir', agent], {
      out: (l) => out.push(l),
      err: (l) => out.push(l),
      prompt: async (q) => {
        asked.push(q)
        return answers.shift() ?? ''
      },
    })
    expect(code).toBe(0)
    expect(asked[0]).toContain('notes')
    expect(asked.some((q) => q.includes('Exclude any?'))).toBe(true)
    const text = out.join('\n')
    expect(text).toContain('.talos-private')
    expect(text).toContain('denylist')
    const saved = JSON.parse(readFileSync(join(home, 'memory.json'), 'utf8'))
    expect(saved.enabled).toBe(true)
    expect(saved.roots).toHaveLength(1)
    expect(saved.roots[0].path).toBe('notes')
    expect(saved.roots[0].exclude).toEqual(['drafts/**', 'projects/**'])
    expect(statSync(join(home, 'memory.json')).mode & 0o777).toBe(0o600)
    const cfg = new ConfigFile(join(home, 'config.json'))
    expect(cfg.load().memory_browser).toBe(true)
    const shown: string[] = []
    expect(await cmdMemory(h.bridge.ctx.env, ['show'], { out: (l) => shown.push(l), err: (l) => shown.push(l) })).toBe(
      0,
    )
    expect(shown.join('\n')).toContain('memory browser: ON')
    expect(shown.join('\n')).toContain('Overview.md')
    expect(shown.join('\n')).not.toContain('Launch checklist')
    expect(await cmdMemory(h.bridge.ctx.env, ['off'], { out: () => {}, err: () => {} })).toBe(0)
    expect(JSON.parse(readFileSync(join(home, 'memory.json'), 'utf8')).enabled).toBe(false)
    expect(cfg.load().memory_browser).toBe(false)
    void env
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
    expect(
      parseMemoryConfig({ ...base, agent_dir: agent, roots: [{ id: 'x', label: 'x', path: '..' }] }, home).ok,
    ).toBe(false)
    // a symlinked root that resolves outside the agent dir
    const outside = tmp('talos-mem-outside-')
    symlinkSync(outside, join(agent, 'linked'))
    expect(
      parseMemoryConfig({ ...base, agent_dir: agent, roots: [{ id: 'x', label: 'x', path: 'linked' }] }, home).ok,
    ).toBe(false)
    expect(
      parseMemoryConfig({ ...base, agent_dir: agent, roots: [{ id: 'x', label: 'x', path: 'notes' }] }, home).ok,
    ).toBe(true)
  })
})

describe('memory reindex', () => {
  const quiet = () => {
    const lines: string[] = []
    return { lines, io: { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) } }
  }
  const indexed = (home: string) => {
    const db = new Database(memoryIndexPath(home), { readonly: true })
    try {
      return (db.query('SELECT count(*) AS n FROM idx_files').get() as { n: number }).n
    } finally {
      db.close()
    }
  }

  describe('a rebuild that fails partway', () => {
    const bulkAgent = () => {
      const agent = makeAgent()
      for (let i = 0; i < 30; i++) put(agent, `notes/bulk/n${i}.md`, `# Bulk ${i}\nzzbulkword ${i}\n`)
      return agent
    }
    const ftsHits = (home: string) => {
      const db = new Database(memoryIndexPath(home), { readonly: true })
      try {
        return (db.query("SELECT count(*) AS n FROM mem_fts WHERE mem_fts MATCH 'zzbulkword'").get() as { n: number }).n
      } finally {
        db.close()
      }
    }
    const explode = (after: number) => ({
      afterNoteIndexed: (n: number) => {
        if (n === after) throw new Error('disk full (test)')
      },
    })

    test('the command fails with exit 1 and a plain line, and the live index is still complete', async () => {
      const x = await start(bulkAgent())
      const before = indexed(x.home)
      expect(ftsHits(x.home)).toBe(30)
      const { lines, io } = quiet()
      const code = await cmdMemory(x.bridge.ctx.env, ['reindex'], { ...io, serviceOptions: explode(10) })
      const text = lines.join('\n')
      expect(code).toBe(1)
      expect(text).toContain('The old index was kept')
      expect(text).not.toContain('Indexed')
      expect(indexed(x.home)).toBe(before)
      expect(ftsHits(x.home)).toBe(30)
      // no scratch index is left behind
      expect(existsSync(`${memoryIndexPath(x.home)}.new`)).toBe(false)
    })
  })
})
