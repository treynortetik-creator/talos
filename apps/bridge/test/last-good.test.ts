// The last-good history of the agent's Claude Code setup: saved after a healthy start, put back by
// `talos-app restore-last-good`. Fictional data only; a temp folder per test; the clock is passed in.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LAST_GOOD_FILES,
  LAST_GOOD_KEEP,
  listVersions,
  restoreLastGood,
  saveLastGood,
  type Version,
} from '../src/last-good.ts'
import { DEFAULT_ASK_RULES } from '../src/permission/ask-rules.ts'

const roots: string[] = []
function world() {
  // tmpdir() can sit under a link (/var, /tmp -> /private): compare against the real path, as the code does
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'lg')))
  roots.push(root)
  const agent = join(root, 'agent')
  const saved = join(root, 'home', 'last-good')
  mkdirSync(join(agent, '.claude'), { recursive: true })
  const put = (rel: string, body: string) => writeFileSync(join(agent, rel), body)
  const get = (rel: string) => readFileSync(join(agent, rel), 'utf8')
  const logs: string[] = []
  const log = { warn: (m: string) => logs.push(m), info: (m: string) => logs.push(m) }
  let t = Date.UTC(2026, 10, 2, 17, 0, 0)
  const now = () => {
    t += 60_000
    return new Date(t)
  }
  const save = () => saveLastGood({ agentDir: agent, dir: saved, log, now })
  return { root, agent, saved, put, get, logs, log, now, save }
}
afterEach(() => {
  for (const r of roots.splice(0)) {
    try {
      chmodSync(join(r, 'agent', '.claude'), 0o700)
    } catch {}
    rmSync(r, { recursive: true, force: true })
  }
})

const MCP = '{"mcpServers":{"talos-app":{"command":"bun","args":["run","server.ts"]}}}\n'
const MCP2 = '{"mcpServers":{}}\n'
const SETTINGS = '{"permissions":{"ask":["Bash(git push *)"]}}\n'
const versions = (w: ReturnType<typeof world>) => listVersions(w.saved).versions

function io(answer = 'y', during?: () => void) {
  const out: string[] = []
  const err: string[] = []
  const asked: string[] = []
  return {
    out,
    err,
    asked,
    io: {
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      prompt: async (q: string) => {
        asked.push(q)
        during?.()
        return answer
      },
    },
  }
}
const env = (w: ReturnType<typeof world>) => ({ TALOS_APP_HOME: join(w.root, 'home') })
const run = (w: ReturnType<typeof world>, args: string[], i: ReturnType<typeof io>) =>
  restoreLastGood(args, i.io, env(w))

describe('saving a version', () => {
  test('saves the files that parse into a timestamped folder that records where they came from, and nothing else', () => {
    const w = world()
    w.put('.mcp.json', MCP)
    w.put('.claude/settings.json', SETTINGS)
    w.put('.claude/settings.local.json', '{"model":"x"}')
    w.put('.claude/notes.txt', 'private')
    w.put('CLAUDE.md', 'private')
    w.save()
    const [v] = versions(w)
    expect(versions(w).length).toBe(1)
    expect(v?.agentDir).toBe(w.agent)
    expect(v?.files).toEqual([...LAST_GOOD_FILES])
    expect(v?.savedAt).toBe('2026-11-02T17:01:00.000Z')
    expect(readFileSync(join(v?.path as string, '.mcp.json'), 'utf8')).toBe(MCP)
    expect(readFileSync(join(v?.path as string, '.claude', 'settings.json'), 'utf8')).toBe(SETTINGS)
    expect(readdirSync(v?.path as string).sort()).toEqual(['.claude', '.mcp.json', 'meta.json'])
    expect(readdirSync(join(v?.path as string, '.claude')).sort()).toEqual(['settings.json', 'settings.local.json'])
  })

  test('the folders are 0700, the copies 0600, and a loose existing last-good folder is tightened', () => {
    const w = world()
    mkdirSync(w.saved, { recursive: true, mode: 0o755 })
    chmodSync(w.saved, 0o755)
    w.put('.mcp.json', MCP)
    w.save()
    expect(statSync(w.saved).mode & 0o777).toBe(0o700)
    const v = versions(w)[0]?.path as string
    expect(statSync(v).mode & 0o777).toBe(0o700)
    expect(statSync(join(v, '.mcp.json')).mode & 0o777).toBe(0o600)
    expect(statSync(join(v, 'meta.json')).mode & 0o777).toBe(0o600)
  })

  test('a file that does not parse is not saved, and says so in the log; older versions stay', () => {
    const w = world()
    w.put('.mcp.json', MCP)
    w.put('.claude/settings.json', SETTINGS)
    w.save()
    w.put('.mcp.json', '')
    w.put('.claude/settings.json', '{"permissions": ')
    w.save()
    expect(versions(w).length).toBe(1)
    expect(w.logs.join('\n')).toContain('does not parse')
  })

  test('keeps the newest 10 distinct versions', () => {
    const w = world()
    for (let i = 0; i < LAST_GOOD_KEEP + 4; i++) {
      w.put('.mcp.json', `{"mcpServers":{"s${i}":{}}}`)
      w.save()
    }
    const vs = versions(w)
    expect(LAST_GOOD_KEEP).toBe(10)
    expect(vs.length).toBe(10)
    expect(readFileSync(join(vs[0]?.path as string, '.mcp.json'), 'utf8')).toContain('s13')
    expect(readFileSync(join(vs[9]?.path as string, '.mcp.json'), 'utf8')).toContain('s4')
  })

  test('restore backups never push out the newest 3 start versions', async () => {
    const w = world()
    for (let i = 0; i < 3; i++) {
      w.put('.mcp.json', `{"mcpServers":{"start${i}":{}}}`)
      w.save()
    }
    for (let i = 0; i < LAST_GOOD_KEEP + 4; i++) {
      const starts = versions(w).filter((v) => v.source === 'start')
      const pick: Version | undefined = starts[i % 2 === 0 ? starts.length - 1 : 0]
      if (!pick) break // every start version is gone: the assertions below say so
      const n = versions(w).findIndex((v) => v.name === pick.name) + 1
      expect(await run(w, ['--version', String(n), '--yes'], io())).toBe(0)
    }
    const vs = versions(w)
    const starts = vs.filter((v) => v.source === 'start')
    expect(vs.length).toBeLessThanOrEqual(LAST_GOOD_KEEP)
    expect(starts.map((v) => readFileSync(join(v.path, '.mcp.json'), 'utf8').match(/start\d/)?.[0])).toEqual([
      'start2',
      'start1',
      'start0',
    ])
  })
})

describe('talos-app restore-last-good', () => {
  function two(w: ReturnType<typeof world>) {
    w.put('.mcp.json', MCP)
    w.put('.claude/settings.json', SETTINGS)
    w.save()
    w.put('.mcp.json', MCP2)
    w.save()
  }

  test('with the current content equal to the newest version, it restores the one before it', async () => {
    const w = world()
    two(w)
    const i = io()
    expect(await run(w, [], i)).toBe(0)
    expect(w.get('.mcp.json')).toBe(MCP)
  })

  test('with a broken current file, it restores the newest version', async () => {
    const w = world()
    two(w)
    w.put('.mcp.json', '')
    expect(await run(w, [], io())).toBe(0)
    expect(w.get('.mcp.json')).toBe(MCP2)
  })

  test('--version n restores that one; a number that is not in the list is refused', async () => {
    const w = world()
    two(w)
    expect(await run(w, ['--version', '2'], io())).toBe(0)
    expect(w.get('.mcp.json')).toBe(MCP)
    const i = io()
    expect(await run(w, ['--version', '99'], i)).toBe(1)
    expect(i.err.join('\n')).toContain('no version 99')
    expect(await run(w, ['--version', 'x'], io())).toBe(1)
  })

  test('--agent-dir must match the recorded folder; another folder is refused and nothing is written', async () => {
    const w = world()
    two(w)
    w.put('.mcp.json', '')
    const other = join(w.root, 'elsewhere')
    mkdirSync(other)
    const i = io()
    expect(await restoreLastGood(['--yes', '--agent-dir', other], i.io, env(w))).toBe(1)
    expect(i.err.join('\n')).toContain(w.agent)
    expect(w.get('.mcp.json')).toBe('')
    expect(readdirSync(other)).toEqual([])
    expect(await restoreLastGood(['--yes', '--agent-dir', w.agent], io().io, env(w))).toBe(0)
  })

  test('the files it is about to replace are saved as a new version first, and --version brings them back exactly', async () => {
    const w = world()
    two(w)
    w.put('.mcp.json', '{ my half-written edit')
    expect(await run(w, ['--yes'], io())).toBe(0)
    expect(w.get('.mcp.json')).toBe(MCP2)
    expect(versions(w).length).toBe(3)
    const undo = io()
    expect(await run(w, ['--yes', '--version', '1'], undo)).toBe(0)
    expect(w.get('.mcp.json')).toBe('{ my half-written edit')
  })

  test('a file that changed after the plan was shown is not overwritten, and nothing is written or saved', async () => {
    const w = world()
    two(w)
    w.put('.mcp.json', '{"first":1}')
    w.put('.claude/settings.json', '{"x":1}')
    const i = io('y', () => w.put('.claude/settings.json', '{"edited while the question was open":1}'))
    expect(await run(w, [], i)).toBe(1)
    expect(i.err.join('\n')).toContain('changed')
    expect(w.get('.mcp.json')).toBe('{"first":1}')
    expect(w.get('.claude/settings.json')).toBe('{"edited while the question was open":1}')
    expect(versions(w).length).toBe(2)
  })

  test('a partial failure names the files written and the file that failed', async () => {
    const w = world()
    two(w)
    w.put('.mcp.json', '')
    w.put('.claude/settings.json', '{"x":1}')
    chmodSync(join(w.agent, '.claude'), 0o500)
    const i = io()
    expect(await run(w, ['--yes'], i)).toBe(1)
    expect(i.out.join('\n')).toMatch(/wrote.*\.mcp\.json/)
    expect(i.err.join('\n')).toContain('.claude/settings.json')
    expect(w.get('.mcp.json')).toBe(MCP2)
    expect(readdirSync(join(w.agent, '.claude')).filter((n) => n.endsWith('.tmp'))).toEqual([])
  })

  test('writes through a symlink: the link stays a link and the target changes', async () => {
    const w = world()
    two(w)
    const real = join(w.root, 'dotfiles-mcp.json')
    writeFileSync(real, '')
    chmodSync(real, 0o640)
    rmSync(join(w.agent, '.mcp.json'))
    symlinkSync(real, join(w.agent, '.mcp.json'))
    const i = io()
    expect(await run(w, ['--yes'], i)).toBe(0)
    expect(lstatSync(join(w.agent, '.mcp.json')).isSymbolicLink()).toBe(true)
    expect(readlinkSync(join(w.agent, '.mcp.json'))).toBe(real)
    expect(readFileSync(real, 'utf8')).toBe(MCP2)
    expect(statSync(real).mode & 0o777).toBe(0o640)
    expect(i.out.join('\n')).toContain(`wrote .mcp.json (through the link to ${real})`)
    // the plan names the outside file before anything is written, so the owner approves the write they get
    const planned = i.out.findIndex((l) => l.includes(`this writes ${real}, outside the agent folder`))
    const wrote = i.out.findIndex((l) => l.includes('wrote .mcp.json (through the link'))
    expect(planned).toBeGreaterThan(-1)
    expect(planned).toBeLessThan(wrote)
  })

  test('refuses to restore through a .claude that is a link to a folder outside the agent folder', async () => {
    const w = world()
    two(w)
    w.put('.claude/settings.json', '{"changed":true}\n')
    const outside = join(w.root, 'dotfiles-claude')
    renameSync(join(w.agent, '.claude'), outside)
    symlinkSync(outside, join(w.agent, '.claude'))
    const before = readFileSync(join(outside, 'settings.json'), 'utf8')
    const savedBefore = versions(w).length
    const i = io()
    expect(await run(w, ['--yes'], i)).toBe(1)
    const msg = i.err.join('\n')
    expect(msg).toContain('.claude is a symlink')
    expect(msg).toContain(outside)
    expect(msg).toContain('--file .mcp.json')
    expect(readFileSync(join(outside, 'settings.json'), 'utf8')).toBe(before)
    expect(w.get('.mcp.json')).toBe(MCP2)
    expect(versions(w).length).toBe(savedBefore)
    // a file outside .claude can still be restored
    expect(await run(w, ['--yes', '--file', '.mcp.json'], io())).toBe(0)
    expect(w.get('.mcp.json')).toBe(MCP)
  })

  test('a .mcp.json that is a dangling link to outside the agent folder is refused and nothing is created', async () => {
    const w = world()
    two(w)
    const target = join(w.root, 'dotfiles', 'mcp.json')
    rmSync(join(w.agent, '.mcp.json'))
    symlinkSync(target, join(w.agent, '.mcp.json'))
    const i = io()
    expect(await run(w, ['--yes'], i)).toBe(1)
    const msg = i.err.join('\n')
    expect(msg).toContain(join(w.agent, '.mcp.json'))
    expect(msg).toContain('outside the agent folder')
    expect(msg).toContain('Nothing was written')
    expect(msg).toContain(join(versions(w)[0]?.path ?? 'missing', '.mcp.json')) // the saved copy, to copy by hand
    expect(existsSync(join(w.root, 'dotfiles'))).toBe(false)
    expect(lstatSync(join(w.agent, '.mcp.json')).isSymbolicLink()).toBe(true)
  })

  test('a .claude that becomes a link outside while the question is open is caught before the write', async () => {
    const w = world()
    two(w)
    w.put('.claude/settings.json', '{"changed":true}\n')
    const outside = join(w.root, 'dotfiles-claude')
    const i = io('y', () => {
      renameSync(join(w.agent, '.claude'), outside) // same contents, so the "changed" check alone cannot tell
      symlinkSync(outside, join(w.agent, '.claude'))
    })
    expect(await run(w, [], i)).toBe(1)
    expect(i.err.join('\n')).toContain('.claude is a symlink')
    expect(readFileSync(join(outside, 'settings.json'), 'utf8')).toBe('{"changed":true}\n')
    expect(w.get('.mcp.json')).toBe(MCP2)
  })

  test('a sibling folder whose name starts with the agent folder name is outside it', async () => {
    const w = world()
    two(w)
    w.put('.claude/settings.json', '{"changed":true}\n')
    const sibling = join(w.root, 'agent-x', 'claude')
    mkdirSync(sibling, { recursive: true })
    writeFileSync(join(sibling, 'settings.json'), 'keep\n')
    rmSync(join(w.agent, '.claude'), { recursive: true })
    symlinkSync(sibling, join(w.agent, '.claude'))
    const i = io()
    expect(await run(w, ['--yes'], i)).toBe(1)
    expect(i.err.join('\n')).toContain('outside the agent folder')
    expect(readFileSync(join(sibling, 'settings.json'), 'utf8')).toBe('keep\n')
  })

  test('asks y/N first, and a no changes nothing', async () => {
    const w = world()
    two(w)
    w.put('.mcp.json', '{}')
    const i = io('n')
    expect(await run(w, [], i)).toBe(1)
    expect(i.asked.length).toBe(1)
    expect(w.get('.mcp.json')).toBe('{}')
    expect(versions(w).length).toBe(2)
  })

  test('a saved copy that does not parse is refused, plainly, and nothing is written', async () => {
    const w = world()
    two(w)
    writeFileSync(join(versions(w)[0]?.path as string, '.claude', 'settings.json'), '{"permissions":')
    w.put('.mcp.json', '')
    const i = io()
    expect(await run(w, ['--yes'], i)).toBe(1)
    expect(i.err.join('\n')).toContain('does not parse')
    expect(w.get('.mcp.json')).toBe('')
  })

  test('a version folder with unreadable notes is skipped, not fatal', async () => {
    const w = world()
    two(w)
    mkdirSync(join(w.saved, '20260101T000000000Z'))
    writeFileSync(join(w.saved, '20260101T000000000Z', 'meta.json'), '{nope')
    w.put('.mcp.json', '')
    const i = io()
    expect(await run(w, ['--yes'], i)).toBe(0)
    expect(i.out.concat(i.err).join('\n')).toContain('unreadable')
    expect(w.get('.mcp.json')).toBe(MCP2)
  })

  const HOOK = '{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"exit 2"}]}]}}\n'

  test('a setup file that is not in the chosen version is named, moved aside after the y/N, and kept in the backup', async () => {
    const w = world()
    two(w)
    w.put('.claude/settings.local.json', HOOK)
    const i = io()
    expect(await run(w, [], i)).toBe(0)
    const shown = i.out.join('\n')
    expect(shown).toContain('.claude/settings.local.json')
    expect(shown).toMatch(/moved aside|not in this version/)
    expect(shown).not.toContain('already matches')
    expect(i.asked.length).toBe(1)
    expect(existsSync(join(w.agent, '.claude', 'settings.local.json'))).toBe(false)
    expect(w.get('.mcp.json')).toBe(MCP2) // the newest version: the extra file is what differs
    const backup = versions(w)[0]
    expect(backup?.source).toBe('restore')
    expect(readFileSync(join(backup?.path as string, '.claude', 'settings.local.json'), 'utf8')).toBe(HOOK)
  })

  test('an extra file that changes while the question is open is not moved', async () => {
    const w = world()
    two(w)
    w.put('.claude/settings.local.json', HOOK)
    const i = io('y', () => w.put('.claude/settings.local.json', '{"edited":1}'))
    expect(await run(w, [], i)).toBe(1)
    expect(w.get('.claude/settings.local.json')).toBe('{"edited":1}')
  })
})

describe('a folder name far in the future cannot stall a save', () => {
  const FUTURE = '99991231T235959999Z'
  test('a 9999 folder exists: the save finishes at once, is named from the clock, and says it ignored the odd folder', () => {
    const w = world()
    w.put('.mcp.json', MCP)
    mkdirSync(join(w.saved, FUTURE), { recursive: true })
    const t0 = Date.now()
    w.save()
    expect(Date.now() - t0).toBeLessThan(2000)
    const names = readdirSync(w.saved).sort()
    expect(names).toHaveLength(2)
    expect(names[0]).toBe('20261102T170100000Z')
    expect(w.logs.some((l) => l.includes('ignored') && l.includes(FUTURE))).toBe(true)
  })
})

describe('restore only suggests or picks start versions', () => {
  function withNewerBackup(w: ReturnType<typeof world>) {
    w.put('.mcp.json', MCP)
    w.save()
    w.put('.mcp.json', MCP2)
    w.save()
    // a restore leaves a newer pre-restore backup holding what it replaced
    w.put('.mcp.json', '{"mcpServers":{"mine":{}}}\n')
  }
  test('with a newer backup present, the default pick is the newest start version, never the backup', async () => {
    const w = world()
    withNewerBackup(w)
    expect(await run(w, ['--yes'], io())).toBe(0) // writes MCP2, backs up "mine"
    expect(versions(w)[0]?.source).toBe('restore')
    w.put('.mcp.json', '{ broken')
    const i = io()
    expect(await run(w, ['--yes'], i)).toBe(0)
    expect(w.get('.mcp.json')).toBe(MCP2)
    expect(i.out.join('\n')).toContain('will put back version 2')
  })
})

describe('a restore through a link to a file outside the agent folder says so, even with --yes', () => {
  test('a warning line goes to the error output, naming the real file', async () => {
    const w = world()
    w.put('.mcp.json', MCP)
    w.save()
    w.put('.mcp.json', MCP2)
    w.save()
    const real = join(w.root, 'dotfiles-mcp.json')
    writeFileSync(real, '{}\n')
    rmSync(join(w.agent, '.mcp.json'))
    symlinkSync(real, join(w.agent, '.mcp.json'))
    const i = io()
    expect(await run(w, ['--yes'], i)).toBe(0)
    expect(readFileSync(real, 'utf8')).toBe(MCP2)
    expect(i.err.join('\n')).toContain(
      `warning: .mcp.json is a link, so this restore writes ${real}, outside the agent folder`,
    )
  })
})

describe('talos-app restore-last-good --newest-start', () => {
  function two(w: ReturnType<typeof world>) {
    w.put('.mcp.json', MCP)
    w.put('.claude/settings.json', SETTINGS)
    w.save()
    w.put('.mcp.json', MCP2)
    w.save()
  }

  test('with the folder equal to the newest start version it does nothing, and never falls back to an older one', async () => {
    const w = world()
    two(w)
    const i = io()
    expect(await run(w, ['--yes', '--newest-start'], i)).toBe(0)
    expect(i.out.join('\n')).toContain('Nothing to do')
    expect(w.get('.mcp.json')).toBe(MCP2)
    expect(versions(w).length).toBe(2)
    expect(i.asked).toEqual([])
  })

  test('it never picks a restore backup, even when that is the newest version', async () => {
    const w = world()
    two(w)
    w.put('.mcp.json', '{"broken":')
    expect(await run(w, ['--yes'], io())).toBe(0) // writes a restore backup holding the broken file
    expect(versions(w)[0]?.source).toBe('restore')
    w.put('.mcp.json', '{}')
    expect(await run(w, ['--yes', '--newest-start'], io())).toBe(0)
    expect(w.get('.mcp.json')).toBe(MCP2)
  })

  test('with --agent-dir, a newest start version from another folder is refused, and no older version is tried', async () => {
    const w = world()
    two(w) // two versions from the agent folder
    const other = join(w.root, 'other')
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, '.mcp.json'), MCP)
    saveLastGood({ agentDir: other, dir: w.saved, log: w.log, now: w.now }) // the newest start version, from elsewhere
    w.put('.mcp.json', '{}')
    const i = io()
    expect(await run(w, ['--yes', '--newest-start', '--agent-dir', w.agent], i)).toBe(1)
    expect(i.err.join('\n')).toContain('was saved from')
    expect(i.err.join('\n')).toContain('Nothing was written')
    expect(w.get('.mcp.json')).toBe('{}')
    expect(versions(w).length).toBe(3)
  })
})

describe('restore-last-good is owner only and asks first', () => {
  const asks = (cmd: string) =>
    DEFAULT_ASK_RULES.some((rule) => {
      const inner = /^Bash\((.*)\)$/.exec(rule)?.[1] ?? ''
      return new RegExp(
        `^${inner
          .split('*')
          .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
          .join('.*')}$`,
      ).test(cmd)
    })

  test('the ask rules match every spelling rollback has', () => {
    for (const cmd of [
      'talos-app restore-last-good',
      'talos-app restore-last-good --yes',
      '/home/alex/.local/bin/talos-app restore-last-good --yes',
      'bun run /home/alex/talos/apps/bridge/src/cli.ts restore-last-good --yes',
      'bun run apps/bridge/src/cli.ts restore-last-good --dry-run',
      'bun /home/alex/talos/apps/bridge/src/cli.ts restore-last-good',
      'bun run /home/alex/talos/apps/bridge/src/cli.ts  restore-last-good --yes',
      'bun run /home/alex/talos/apps/bridge/src/cli.ts "restore-last-good" --yes',
      "talos-app 'restore-last-good' --yes",
      'talos-app  restore-last-good --yes',
      '"talos-app" restore-last-good --yes',
      "'talos-app' restore-last-good --yes",
      'bun run "/home/alex/my repo/apps/bridge/src/cli.ts" restore-last-good --yes',
      "bun run '/home/alex/my repo/apps/bridge/src/cli.ts' restore-last-good --yes",
      'pnpm cli restore-last-good --yes',
      'bun run cli -- restore-last-good --yes',
      'pnpm cli -- restore-last-good --yes',
      'bun apps/bridge/src/cli.ts -- restore-last-good --yes',
      'talos-app -- restore-last-good --yes',
      'talos-app\trestore-last-good',
      'talos-app   restore-last-good',
      '"talos-app" "restore-last-good"',
      'bun run --cwd /home/alex/talos/apps/bridge --silent cli restore-last-good --yes',
      'cd /home/alex/talos && talos-app restore-last-good --yes',
      'talos-app "restore-last-good" --yes',
      'talos restore-last-good --yes',
      'talos restore-last-good',
      '/home/alex/.local/bin/talos restore-last-good --yes',
      'bun run /home/alex/talos/apps/bridge/src/talos.ts restore-last-good --yes',
      'bun run apps/bridge/src/talos.ts restore-last-good --dry-run',
      'bun /home/alex/talos/apps/bridge/src/talos.ts  restore-last-good',
      'bun run "/home/alex/my repo/apps/bridge/src/talos.ts" restore-last-good --yes',
      "bun run '/home/alex/my repo/apps/bridge/src/talos.ts' restore-last-good --yes",
      'bun apps/bridge/src/talos.ts -- restore-last-good --yes',
      '"talos" restore-last-good --yes',
      "talos 'restore-last-good' --yes",
      'talos\trestore-last-good',
      'talos -- restore-last-good --yes',
      'cd /home/alex/talos && talos restore-last-good --yes',
    ])
      expect(asks(cmd), cmd).toBe(true)
  })
})
