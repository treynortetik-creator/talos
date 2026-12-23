// A file's real path, resolved by walking it (src/real-file.ts): a file keeps the name it was found by. On macOS a file's realpath
// can come back as another of its hard-linked names, so each check here gives a file a second name, uses that name
// concurrently, and asks again and again. On Linux these pass either way.
// gate-reads: apps/bridge/src/*
import { afterEach, describe, expect, it } from 'bun:test'
import {
  chmodSync,
  closeSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { real as guardReal } from '../src/guards/rules.ts'
import { planAskRules, writePlan } from '../src/permission/ask-rules.ts'
import { realFileSync, walkLinks } from '../src/real-file.ts'
import { openResolvedNoFollow, readRegularFile } from '../src/safe-open.ts'
import { mainSettings } from '../src/supervisor/worker-policy.ts'

const dirs: string[] = []
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-real-file-')))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/**
 * Calls `check` over and over for `ms`, with `other` (a second name of the file under test) opened concurrently by four worker
 * threads (a name missing for a moment is skipped), and returns what `check` said was wrong (each wrong answer once). The
 * workers are stopped and awaited: none is left behind. Threads, not processes: with `cat` children, a child's close was not
 * seen (one run: 328 spawns, 327 closes), which hung this helper in about 1 run in 4 on a loaded Mac (2026-11-13). The cause is
 * unproven (it did not reproduce standalone). The threads also give realpath the other name far more often (about 98% of
 * calls, against 15% with four `cat` loops, on the M5).
 */
async function withSecondNameUsed(other: string, ms: number, check: () => string | null): Promise<string[]> {
  const src = `const { closeSync, openSync } = require('node:fs')
let go = true
onmessage = () => { go = false }
postMessage('ready')
;(async () => {
  while (go) {
    for (let i = 0; i < 200; i++)
      try {
        closeSync(openSync(${JSON.stringify(other)}, 'r'))
      } catch {} // a test may take the name away and back meanwhile, as \`cat\` would find it gone
    await new Promise((r) => setTimeout(r, 0))
  }
  postMessage('stopped')
})()`
  const url = URL.createObjectURL(new Blob([src], { type: 'application/javascript' }))
  const readers = [0, 1, 2, 3].map(() => new Worker(url))
  // each worker says 'ready', then 'stopped' once asked to stop; an error fails the wait it comes in
  const said = readers.map((w) => {
    const next: Record<string, () => void> = {}
    const ready = new Promise<void>((r) => (next.ready = r))
    const stopped = new Promise<void>((r) => (next.stopped = r))
    const failed = new Promise<never>((_, reject) => (w.onerror = (e) => reject(e)))
    failed.catch(() => {}) // surfaced by the wait it races, not as an unhandled rejection
    w.onmessage = (e) => next[e.data as string]?.()
    // a worker that fails after it is ready only ends its readers sooner; the stop wait below never rejects
    return { ready: Promise.race([ready, failed]), stopped: Promise.race([stopped, failed]).catch(() => {}) }
  })
  const wrong = new Set<string>()
  try {
    // the clock starts once every worker is opening the other name, so a slow start never shortens the check
    await Promise.race([
      Promise.all(said.map((s) => s.ready)),
      new Promise((_, reject) => setTimeout(() => reject(new Error('the readers did not start in 10 s')), 10_000)),
    ])
    const until = Date.now() + ms
    while (Date.now() < until) {
      for (let i = 0; i < 20; i++) {
        const why = check()
        if (why !== null) wrong.add(why)
      }
      await new Promise((r) => setTimeout(r, 1))
    }
  } finally {
    for (const w of readers) w.postMessage('stop')
    // a worker that never says 'stopped' is ended anyway after 2 s, so the helper never hangs on one
    await Promise.race([Promise.all(said.map((s) => s.stopped)), new Promise((r) => setTimeout(r, 2000))]).finally(
      () => {
        for (const w of readers) w.terminate()
        URL.revokeObjectURL(url)
      },
    )
  }
  return [...wrong]
}

describe('realFileSync: a path through its links, as the kernel follows them', () => {
  it('is realpathSync for a file with one name, a folder, the root and a relative path', () => {
    const d = tmp()
    mkdirSync(join(d, 'real'))
    writeFileSync(join(d, 'real', 'f'), 'x')
    symlinkSync(join(d, 'real'), join(d, 'dirlink'))
    symlinkSync('real/f', join(d, 'rel'))
    symlinkSync(join(d, 'rel'), join(d, 'chain'))
    for (const p of [
      join(d, 'real', 'f'),
      join(d, 'dirlink', 'f'),
      join(d, 'rel'),
      join(d, 'chain'),
      join(d, 'dirlink'),
      '/',
    ])
      expect(realFileSync(p)).toBe(realpathSync(p))
    expect(realFileSync('.')).toBe(realpathSync('.'))
    expect(realFileSync(join(d, 'real', '..', 'real', 'f'))).toBe(join(d, 'real', 'f'))
  })
  it('a `..` after a linked folder climbs from where that folder really is, not from the link', () => {
    const d = tmp()
    mkdirSync(join(d, 'a', 'b'), { recursive: true })
    writeFileSync(join(d, 'a', 'f'), 'right')
    writeFileSync(join(d, 'f'), 'wrong')
    symlinkSync(join(d, 'a', 'b'), join(d, 'blink'))
    symlinkSync('blink/../f', join(d, 'via')) // the kernel: <d>/a/b/.. is <d>/a, so <d>/a/f
    expect(realFileSync(join(d, 'via'))).toBe(join(d, 'a', 'f'))
    expect(readFileSync(realFileSync(join(d, 'via')), 'utf8')).toBe('right')
  })
  it('a file with a second name (a hard link) keeps its own', async () => {
    const d = tmp()
    writeFileSync(join(d, 'mine'), 'x')
    linkSync(join(d, 'mine'), join(d, 'other'))
    const wrong = await withSecondNameUsed(join(d, 'other'), 1500, () => {
      const got = realFileSync(join(d, 'mine'))
      return got === join(d, 'mine') ? null : got
    })
    expect(wrong).toEqual([])
  })
})

// a case-folding volume (a Mac's usual one): another spelling names the same file
const FOLDS = (() => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-real-file-case-')))
  try {
    writeFileSync(join(d, 'a'), '')
    try {
      readFileSync(join(d, 'A'))
      return true
    } catch {
      return false
    }
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})()

describe.skipIf(!FOLDS)(
  'on a case-folding volume, names come back as the disk spells them (as realpath gives them)',
  () => {
    it('a protected folder named in another case still keeps an agent’s linked settings out (ask-rules)', () => {
      const d = tmp()
      mkdirSync(join(d, 'cfg', '.claude'), { recursive: true })
      mkdirSync(join(d, 'agent'))
      symlinkSync(join(d, 'cfg', '.claude'), join(d, 'agent', '.claude'))
      expect(() =>
        planAskRules(join(d, 'agent', '.claude', 'settings.json'), ['Bash(rm:*)'], {
          root: join(d, 'agent'),
          protectedRoots: [join(d, 'cfg', '.Claude')],
        }),
      ).toThrow('which this command never writes for an agent folder')
    })
  },
)

describe('the guards resolve a path into a folder that cannot be read (only searched) to where it leads', () => {
  it('a protected file reached through a link into a 0311 folder is named by where it is, never by the link', () => {
    const d = tmp()
    mkdirSync(join(d, 'prot'))
    writeFileSync(join(d, 'prot', 'config.json'), '{}')
    symlinkSync(join(d, 'prot'), join(d, 'link'))
    chmodSync(join(d, 'prot'), 0o311)
    try {
      // macOS: a folder's spelling needs it readable (on Linux, or as root, the folder's realpath works and this is not reached)
      if (process.platform === 'darwin' && process.getuid?.() !== 0)
        expect(() => realFileSync(join(d, 'link', 'config.json'))).toThrow(expect.objectContaining({ code: 'EACCES' }))
      expect(walkLinks(join(d, 'link', 'config.json'))).toBe(join(d, 'prot', 'config.json'))
      expect(guardReal(join(d, 'link', 'config.json'))).toBe(join(d, 'prot', 'config.json'))
      expect(guardReal(join(d, 'link', 'new.json'))).toBe(join(d, 'prot', 'new.json'))
    } finally {
      chmodSync(join(d, 'prot'), 0o755)
    }
  })
})

describe('the open that keeps a read inside a folder (safe-open.ts) is judged by the file, not by its name', () => {
  it('a hard-linked file opens and reads every time', async () => {
    const d = tmp()
    writeFileSync(join(d, 'mine'), 'content')
    linkSync(join(d, 'mine'), join(d, 'other'))
    const wrong = await withSecondNameUsed(join(d, 'other'), 1500, () => {
      const text = readRegularFile(join(d, 'mine'), 1024)?.toString('utf8') ?? null
      if (text !== 'content') return `readRegularFile: ${text}`
      try {
        const fd = openResolvedNoFollow(join(d, 'mine'))
        closeSync(fd)
      } catch (e) {
        return `openResolvedNoFollow: ${(e as Error).message}`
      }
      return null
    })
    expect(wrong).toEqual([])
  })
})

describe('Main’s own --settings with another name: its /-rules stay rooted at its own folder', () => {
  it('every read roots Read(/secrets/**) at the folder Main’s file is in', async () => {
    const d = tmp()
    const agentDir = join(d, 'agent')
    for (const f of [agentDir, join(d, 'dotfiles'), join(d, 'elsewhere')]) mkdirSync(f)
    const own = join(d, 'dotfiles', 'main.json')
    writeFileSync(own, JSON.stringify({ permissions: { deny: ['Read(/secrets/**)'] } }))
    linkSync(own, join(d, 'elsewhere', 'x.json'))
    const right = [`Read(/${join(d, 'dotfiles')}/secrets/**)`]
    const wrong = await withSecondNameUsed(join(d, 'elsewhere', 'x.json'), 1500, () => {
      const s = mainSettings(['--settings', own], agentDir)
      const deny = 'deny' in s ? s.deny : null
      return JSON.stringify(deny) === JSON.stringify(right) ? null : `${s.kind}: ${JSON.stringify(deny)}`
    })
    expect(wrong).toEqual([])
  })
})

describe('an ask rule for the owner’s settings file with another name is written to that file', () => {
  it('the plan targets the owner’s file and the rule lands there', async () => {
    const d = tmp()
    const owner = join(d, 'claude', 'settings.json')
    const other = join(d, 'agent', '.claude', 'settings.local.json')
    mkdirSync(join(d, 'claude'))
    mkdirSync(join(d, 'agent', '.claude'), { recursive: true })
    const fresh = () => {
      // each round: the owner's file with one name more (the write replaces it, which ends the link)
      rmSync(other, { force: true })
      writeFileSync(owner, '{}\n')
      linkSync(owner, other)
    }
    fresh()
    const wrong = await withSecondNameUsed(other, 1500, () => {
      try {
        const plan = planAskRules(owner, ['Bash(rm:*)'])
        if (plan.target !== owner) return `planned for ${plan.target}`
        writePlan(plan)
        const rules = JSON.parse(readFileSync(owner, 'utf8')).permissions?.ask
        if (JSON.stringify(rules) !== '["Bash(rm:*)"]') return `the owner's file has ${JSON.stringify(rules)}`
        return null
      } catch (e) {
        return (e as Error).message.replaceAll(d, '<d>')
      } finally {
        fresh()
      }
    })
    expect(wrong).toEqual([])
  })
})
