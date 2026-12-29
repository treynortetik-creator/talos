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
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LAST_GOOD_KEEP, listVersions, restoreLastGood, saveLastGood, type Version } from '../src/last-good.ts'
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

  test('with a broken current file, it restores the newest version', async () => {
    const w = world()
    two(w)
    w.put('.mcp.json', '')
    expect(await run(w, [], io())).toBe(0)
    expect(w.get('.mcp.json')).toBe(MCP2)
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

  test('restoring requires approval from a session, including a quoted path', () => {
    for (const cmd of [
      'talos-app restore-last-good --yes',
      'bun run "/home/alex/my repo/apps/bridge/src/talos.ts" restore-last-good --yes',
    ])
      expect(asks(cmd), cmd).toBe(true)
  })
})
