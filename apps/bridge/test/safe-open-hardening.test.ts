import { afterEach, describe, expect, test } from 'bun:test'
import {
  appendFileSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256Hex } from '@talos-app/protocol'
import { normaliseToolResponse } from '../src/apps/captures.ts'
import { MediaError, MediaStore } from '../src/media.ts'
import { MemoryScope } from '../src/memory/scope.ts'
import { openResolvedNoFollow, openSeam, strayLog } from '../src/safe-open.ts'
import { FileIndexer } from '../src/search/files.ts'

const SECRET = 'zzSECRETzz'
const cleanup: string[] = []
afterEach(() => {
  openSeam.beforeOpen = undefined
  openSeam.afterOpen = undefined
  openSeam.afterVerified = undefined
  openSeam.betweenRechecks = undefined
  for (const d of cleanup.splice(0)) rmSync(d, { recursive: true, force: true })
})
const mk = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-sh-')))
  cleanup.push(d)
  return d
}
const put = (path: string, body: string) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, body)
}
const cfg = (agent: string, path = 'notes') =>
  ({
    version: 1,
    enabled: true,
    agent_dir: agent,
    roots: [{ id: 'notes', label: 'Notes', path, include: ['**/*.md'], exclude: [] }],
    max_file_kb: 512,
  }) as never

describe('agent uploads (reply/attach) read through the checked handle', () => {
  function setup() {
    const base = mk()
    const home = join(base, 'home')
    const media = join(home, 'media')
    mkdirSync(media, { recursive: true })
    put(join(home, 'keys.txt'), `${SECRET} device key\n`)
    put(join(base, 'work', 'sub', 'keys.txt'), 'harmless\n')
    const sent: string[] = []
    const http = { putMedia: async (_i: string, b: Uint8Array) => void sent.push(Buffer.from(b).toString()) }
    const store = new MediaStore({ home, media } as never, http as never)
    return { base, home, store, sent }
  }

  test('a folder swapped for a link to the bridge home inside the window: nothing leaves the Mac', async () => {
    const { base, home, store, sent } = setup()
    let hit = 0
    openSeam.beforeOpen = () => {
      hit++
      renameSync(join(base, 'work', 'sub'), join(base, 'work', '.real'))
      symlinkSync(home, join(base, 'work', 'sub'))
    }
    await expect(store.upload(join(base, 'work', 'sub', 'keys.txt'))).rejects.toThrow(MediaError)
    expect(hit).toBe(1) // the read really went through the safe open
    expect(sent).toEqual([])
  })
})

test('the result file swapped for a link inside the window: the outside text is not returned', () => {
  const base = mk()
  const tdir = join(base, 'proj')
  const sid = 'sess1'
  const tr = join(tdir, sid, 'tool-results')
  mkdirSync(tr, { recursive: true })
  const f = join(tr, 'mcp-srv-tool.txt')
  writeFileSync(f, '{"ok":"inside"}')
  put(join(base, 'outside.txt'), `{"leak":"${SECRET}"}`)
  const ctx = {
    server: 'srv',
    tool: 'tool',
    transcript_path: join(tdir, 't.jsonl'),
    session_id: sid,
    nowMs: Date.now(),
  }
  const resp = `Error: result (15 characters) exceeds maximum allowed tokens. Output has been saved to ${f}.`
  let hit = 0
  openSeam.beforeOpen = () => {
    hit++
    rmSync(f)
    symlinkSync(join(base, 'outside.txt'), f)
  }
  const r = normaliseToolResponse(resp, ctx)
  expect(hit).toBe(1)
  expect(JSON.stringify(r)).not.toContain(SECRET)
})

test('a root folder that is now a link out of agent_dir is not a root', () => {
  const base = mk()
  const agent = join(base, 'agent')
  put(join(base, 'other', 'race.md'), `# race\n${SECRET}\n`)
  mkdirSync(agent)
  symlinkSync(join(base, 'other'), join(agent, 'notes')) // what parse saw as a folder inside agent_dir, swapped
  const scope = new MemoryScope(cfg(agent))
  expect(scope.roots).toEqual([])
  expect(scope.open('notes', 'race.md')).toBeNull()
})

describe('the search attachment reader', () => {
  const ID = 'md_00000000000000000000000000'
  type Want = { sha256: string; size: number }
  /** What the history row says about the attachment: the hash and size of the bytes the bridge itself wrote or uploaded. */
  const want = (body: string | Buffer): Want => ({ sha256: sha256Hex(body), size: Buffer.byteLength(body) })
  function media() {
    const base = mk()
    const dir = join(base, 'media')
    mkdirSync(dir)
    const idx = new FileIndexer(null as never, dir) as unknown as {
      read: (id: string, want: Want | null) => string | null
    }
    const sidecar = (path: string, extra: Record<string, unknown> = {}) =>
      writeFileSync(join(dir, `${ID}.json`), JSON.stringify({ path, ...extra }))
    return { base, dir, idx, sidecar }
  }

  test('no row for the attachment (no hash to compare with): refused', () => {
    const { dir, idx, sidecar } = media()
    put(join(dir, `${ID}.txt`), 'hello\n')
    sidecar(join(dir, `${ID}.txt`))
    expect(idx.read(ID, null)).toBeNull()
  })

  test('a file changed after it was sent (other bytes, same size) is refused; so is one of another size', () => {
    const { dir, idx, sidecar } = media()
    put(join(dir, `${ID}.txt`), 'hellp\n')
    sidecar(join(dir, `${ID}.txt`))
    expect(idx.read(ID, want('hello\n'))).toBeNull()
    expect(idx.read(ID, { ...want('hello\n'), size: 7 })).toBeNull()
    expect(idx.read(ID, { sha256: 'a'.repeat(64), size: 6 })).toBeNull()
  })
})

describe.if(process.platform === 'linux')('an exclusive create on Linux (review of 1502cd06)', () => {
  const CREATE = constants.O_RDWR | constants.O_CREAT | constants.O_EXCL
  let warned: string[] = []
  const realWarn = strayLog.warn
  afterEach(() => {
    strayLog.warn = realWarn
  })
  const setup = () => {
    warned = []
    strayLog.warn = (m) => warned.push(m)
    const top = mk()
    mkdirSync(join(top, 'root', 'docs'), { recursive: true })
    mkdirSync(join(top, 'outside'))
    return { top, docs: join(top, 'root', 'docs'), outside: join(top, 'outside') }
  }

  test('the checked folder moved away after its check: the file made in it is taken out of it, and a same-named file at the old path is left alone', () => {
    const { top, docs } = setup()
    const away = join(top, 'away')
    openSeam.afterOpen = (p) => {
      if (p !== join(docs, 'a.md')) return
      // after the create, before its check: the folder goes, and someone's own file of that name takes its place
      renameSync(docs, away)
      mkdirSync(docs)
      writeFileSync(join(docs, 'a.md'), 'their data\n')
    }
    expect(() => openResolvedNoFollow(join(docs, 'a.md'), CREATE)).toThrow('not at the resolved path')
    expect(existsSync(join(away, 'a.md'))).toBe(false) // ours, taken out through the folder handle
    expect(readFileSync(join(docs, 'a.md'), 'utf8')).toBe('their data\n') // never touched
    expect(warned).toEqual([])
  })

  test('a file that is no longer empty is not taken out, and the bridge says where it was left', () => {
    const { top, docs } = setup()
    const away = join(top, 'away')
    openSeam.afterOpen = (p) => {
      if (p !== join(docs, 'a.md')) return
      appendFileSync(join(docs, 'a.md'), 'written meanwhile\n')
      renameSync(docs, away)
    }
    expect(() => openResolvedNoFollow(join(docs, 'a.md'), CREATE)).toThrow()
    expect(readFileSync(join(away, 'a.md'), 'utf8')).toBe('written meanwhile\n')
    expect(warned).toEqual([
      `talos: a file this bridge created (empty when made) was not where it was asked for, and is left at ${JSON.stringify(join(away, 'a.md'))}`,
    ])
  })
})
