// `talos-app lead init <thread-id> --folder <dir>`: a lead's folder, its brief, board, decisions, fence and Stop hook,
// and the thread's session_opts.cwd, set through the config file like every other session change.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import { paths } from '../src/config.ts'
import { cmdLead } from '../src/lead/cli.ts'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (p: string) => {
  const d = mkdtempSync(join(realpathSync(tmpdir()), p))
  made.push(d)
  return d
}

function setup() {
  const talosHome = tmp('tl-home-')
  const agentDir = tmp('tl-agent-')
  writeFileSync(join(agentDir, '.talos-version'), '1')
  // folders must sit under $HOME for the existing check; the tests point it at a fake home through roots
  const base = tmp('tl-lead-')
  const cfgPath = paths(talosHome).configJson
  const cfg = {
    ...defaultConfig,
    threads: [
      ...(defaultConfig as { threads: unknown[] }).threads,
      {
        id: 'trip',
        name: 'Trip',
        kind: 'agent',
        order: 9,
        notify: 'all',
        archived: false,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'garden',
        name: 'Garden',
        kind: 'agent',
        order: 10,
        notify: 'all',
        archived: false,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
  }
  writeFileSync(cfgPath, JSON.stringify(cfg))
  const lines: string[] = []
  const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(`ERR ${l}`), isTerminal: true }
  const env = { home: talosHome } as never
  const claudeDir = join(base, '.claude')
  const run = (
    args: string[],
    deps: { agentDir?: string; claudeDir?: string; pathDirs?: string[]; tmpDirs?: string[] } = {},
  ) => cmdLead(env, args, io, { home: base, claudeDir, pathDirs: [], ...deps })
  return { talosHome, agentDir, base, cfgPath, lines, run, io, env, claudeDir }
}
const cwdOf = (cfgPath: string, id = 'trip') =>
  (JSON.parse(readFileSync(cfgPath, 'utf8')).threads as Array<{ id: string; session_opts?: { cwd?: string } }>).find(
    (t) => t.id === id,
  )?.session_opts?.cwd

describe('lead init', () => {
  test('a root or --protect path with a glob character is refused with nothing written', () => {
    const s = setup()
    const dir = join(s.base, 'trip')
    expect(s.run(['init', 'trip', '--folder', dir, '--agent-dir', s.agentDir, '--protect', join(s.base, 'd*x')])).toBe(
      1,
    )
    expect(existsSync(dir)).toBe(false)
  })

  test("running it again is a no-op: the owner's edits stay, the fence is rewritten, the thread folder is the same", () => {
    const s = setup()
    const dir = join(s.base, 'trip')
    s.run(['init', 'trip', '--folder', dir, '--agent-dir', s.agentDir])
    writeFileSync(join(dir, 'CLAUDE.md'), 'my own brief')
    writeFileSync(join(dir, 'decisions.md'), 'a decision')
    rmSync(join(dir, '.claude/settings.json'))
    expect(s.run(['init', 'trip', '--folder', dir, '--agent-dir', s.agentDir])).toBe(0)
    expect(readFileSync(join(dir, 'CLAUDE.md'), 'utf8')).toBe('my own brief')
    expect(readFileSync(join(dir, 'decisions.md'), 'utf8')).toBe('a decision')
    expect(existsSync(join(dir, '.claude/settings.json'))).toBe(true)
    expect(cwdOf(s.cfgPath)).toBe(dir)
  })

  test('a folder with files it did not create is refused and nothing is written or changed', () => {
    const s = setup()
    const dir = join(s.base, 'mine')
    mkdirSync(dir)
    writeFileSync(join(dir, 'notes.txt'), 'x')
    expect(s.run(['init', 'trip', '--folder', dir, '--agent-dir', s.agentDir])).toBe(1)
    expect(s.lines.join('\n')).toMatch(/not empty/)
    expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(false)
    expect(cwdOf(s.cfgPath)).toBeUndefined()
  })

  test('a lead folder made for another thread is refused', () => {
    const s = setup()
    const dir = join(s.base, 'trip')
    s.run(['init', 'trip', '--folder', dir, '--agent-dir', s.agentDir])
    expect(s.run(['init', 'garden', '--folder', dir, '--agent-dir', s.agentDir])).toBe(1)
    expect(s.lines.join('\n')).toMatch(/another thread|belongs to/)
  })
})

describe('lead init: safety', () => {
  const noFiles = (d: string) => expect(existsSync(d), `${d} must not exist`).toBe(false)
  test('a folder under a symlink that leads into ~/.claude is refused with nothing written', () => {
    const s = setup()
    mkdirSync(join(s.base, '.claude'))
    symlinkSync(join(s.base, '.claude'), join(s.base, 'innocent'))
    expect(s.run(['init', 'trip', '--folder', join(s.base, 'innocent', 'trip'), '--agent-dir', s.agentDir])).toBe(1)
    expect(readdirSync(join(s.base, '.claude'))).toEqual([])
  })
  test('a folder that holds a protected root, or sits inside one the owner added, is refused', () => {
    const s = setup()
    const docs = join(s.base, 'Documents')
    mkdirSync(join(docs, 'taxes'), { recursive: true })
    expect(s.run(['init', 'trip', '--folder', docs, '--agent-dir', s.agentDir, '--protect', join(docs, 'taxes')])).toBe(
      1,
    )
    expect(
      s.run([
        'init',
        'trip',
        '--folder',
        join(docs, 'taxes', 'trip'),
        '--agent-dir',
        s.agentDir,
        '--protect',
        join(docs, 'taxes'),
      ]),
    ).toBe(1)
    noFiles(join(docs, 'taxes', 'trip'))
    expect(existsSync(join(docs, 'CLAUDE.md'))).toBe(false)
  })
  test('a symlinked settings.json, marker, brief, .claude folder or lead folder is refused and never followed', () => {
    for (const rel of ['.claude/settings.json', '.talos-lead', 'CLAUDE.md', '.claude/hooks', '.claude', '']) {
      const s = setup()
      const dir = join(s.base, 'trip')
      expect(s.run(['init', 'trip', '--folder', dir, '--agent-dir', s.agentDir])).toBe(0)
      const victimDir = tmp('tl-victim-')
      const victim = join(victimDir, 'v')
      writeFileSync(victim, 'precious')
      const target = rel ? join(dir, rel) : dir
      const isDir = rel === '.claude' || rel === '.claude/hooks' || rel === ''
      const aim = isDir ? victimDir : victim
      if (rel === '') {
        const moved = `${dir}-real`
        renameSync(dir, moved)
        symlinkSync(moved, dir)
      } else {
        rmSync(target, { recursive: true, force: true })
        symlinkSync(aim, target)
      }
      s.lines.length = 0
      expect(s.run(['init', 'trip', '--folder', dir, '--agent-dir', s.agentDir]), rel || 'folder').toBe(1)
      expect(readFileSync(victim, 'utf8')).toBe('precious')
      expect(readdirSync(victimDir), rel).toEqual(['v'])
    }
  })
})

describe('lead check', () => {
  describe('the sandbox settings', () => {
    const fresh = () => {
      const s = setup()
      const dir = join(s.base, 'trip')
      s.run(['init', 'trip', '--folder', dir, '--agent-dir', s.agentDir, '--sandbox'])
      const sp = join(dir, '.claude/settings.json')
      const edit = (f: (j: never) => void) => {
        const j = JSON.parse(readFileSync(sp, 'utf8'))
        f(j as never)
        writeFileSync(sp, JSON.stringify(j))
      }
      const check = () => {
        s.lines.length = 0
        return { code: s.run(['check', dir, '--agent-dir', s.agentDir]), out: s.lines.join('\n') }
      }
      return { s, dir, edit, check }
    }
    test('a settings.local.json in the lead folder that sets a sandbox key or permissions.allow is a problem', () => {
      for (const local of [{ sandbox: { enabled: false } }, { permissions: { allow: ['Bash(*)'] } }]) {
        const f = fresh()
        writeFileSync(join(f.dir, '.claude/settings.local.json'), JSON.stringify(local))
        const r = f.check()
        expect(r.code).toBe(1)
        expect(r.out).toMatch(/settings\.local\.json/)
      }
      const f = fresh()
      writeFileSync(join(f.dir, '.claude/settings.local.json'), JSON.stringify({ model: 'sonnet' }))
      expect(f.check().code).toBe(0)
    })
    test("the owner's user settings that weaken the sandbox are reported as weakening every lead", () => {
      for (const user of [
        { sandbox: { excludedCommands: ['docker'] } },
        { sandbox: { filesystem: { allowRead: ['/Users/alex'] } } },
        { sandbox: { filesystem: { allowWrite: ['/Users/alex'] } } },
        { sandbox: { filesystem: { disabled: true } } },
      ]) {
        const f = fresh()
        mkdirSync(f.s.claudeDir, { recursive: true })
        writeFileSync(join(f.s.claudeDir, 'settings.json'), JSON.stringify(user))
        const r = f.check()
        expect(r.code).toBe(1)
        expect(r.out).toMatch(/every lead/)
      }
      const f = fresh()
      mkdirSync(f.s.claudeDir, { recursive: true })
      writeFileSync(join(f.s.claudeDir, 'settings.json'), JSON.stringify({ sandbox: { enabled: true }, theme: 'dark' }))
      expect(f.check().code).toBe(0)
    })
  })
})

void homedir
