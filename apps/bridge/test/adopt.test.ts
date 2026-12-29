// `talos-app adopt`: connect a Claude Code folder you already use. It may change .mcp.json and the app-catalog hooks in
// .claude/settings.local.json, and nothing else; it never runs the kit upgrade (it only says how). Owner only, in a terminal.

import { describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { type CliIO, runCli } from '../src/cli-main.ts'
import { mcpEntry } from '../src/mcp-config.ts'
import { approvedFixture, tmp } from './apps/helpers.ts'

const BRIDGE_DIR = resolve(import.meta.dir, '..')
// Another clone, in a fresh temp folder: adopt resolves it on disk, and a path under /home can stall on macOS (autofs).
const otherClone = () => join(tmp('adopt-other-'), 'other-clone', 'apps', 'bridge')

function run(argv: string[], opts: { home?: string; terminal?: boolean; answers?: string[]; userHome?: string } = {}) {
  const out: string[] = []
  const err: string[] = []
  const asked: string[] = []
  const answers = [...(opts.answers ?? [])]
  const io: CliIO = {
    isTerminal: opts.terminal ?? true,
    out: (l) => void out.push(l),
    err: (l) => void err.push(l),
    prompt: async (q) => {
      asked.push(q)
      return answers.shift() ?? 'n'
    },
    sleep: async () => {},
    now: () => Date.now(),
  }
  const env = {
    TALOS_APP_HOME: opts.home ?? tmp('adopt-home-'),
    TALOS_APP_RELAY_URL: 'https://relay.example.com',
    PATH: process.env.PATH,
    HOME: opts.userHome ?? tmp('adopt-user-'),
  }
  return runCli(argv, io, env).then((code) => ({ code, out: out.join('\n'), err: err.join('\n'), asked }))
}

/** Every file under dir (not .git) with its sha256, so "touches nothing else" is a comparison. */
function tree(dir: string, rel = ''): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of readdirSync(join(dir, rel)).sort()) {
    const r = rel ? `${rel}/${name}` : name
    if (statSync(join(dir, r)).isDirectory()) Object.assign(out, tree(dir, r))
    else
      out[r] = createHash('sha256')
        .update(readFileSync(join(dir, r)))
        .digest('hex')
  }
  return out
}
const changed = (a: Record<string, string>, b: Record<string, string>) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).sort()

/** A Claude Code folder with the owner's own files in every Yours place. */
function ownerFolder(extra: Record<string, string> = {}): string {
  const dir = tmp('adopt-agent-')
  const files: Record<string, string> = {
    'CLAUDE.md': '# Mine\nDo it my way.\n',
    'memory/STATE.md': 'owner state\n',
    'memory/notes/a.md': 'a note\n',
    'wiki/me.md': 'about me\n',
    '.claude/skills/mine/SKILL.md': '---\nname: mine\n---\nmy skill\n',
    ...extra,
  }
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(join(dir, p, '..'), { recursive: true })
    writeFileSync(join(dir, p), text)
  }
  return dir
}
const mcpOf = (dir: string) => JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf8'))

describe('talos-app adopt: a folder with no .mcp.json', () => {
  it('writes only .mcp.json (the talos-app server) and leaves CLAUDE.md, memory, wiki and skills byte-identical', async () => {
    const dir = ownerFolder()
    const before = tree(dir)
    const r = await run(['adopt', '--agent-dir', dir, '--yes'])
    expect(r.code).toBe(0)
    expect(changed(before, tree(dir))).toEqual(['.mcp.json'])
    const entry = mcpOf(dir).mcpServers['talos-app']
    expect(entry.args).toEqual(mcpEntry(BRIDGE_DIR, '').args)
    expect(entry.env.TALOS_AGENT_DIR).toBe(resolve(dir))
    for (const f of ['CLAUDE.md', 'memory/STATE.md', 'wiki/me.md', '.claude/skills/mine/SKILL.md'])
      expect(tree(dir)[f]).toBe(before[f])
  })
})

describe('talos-app adopt: a folder that has an .mcp.json', () => {
  it('a talos-app entry that runs another clone is refused with exit 3, changing nothing', async () => {
    const clone = otherClone()
    const foreign = { command: 'bun', args: ['run', '--cwd', clone, '--silent', 'start'] }
    const dir = ownerFolder({ '.mcp.json': JSON.stringify({ mcpServers: { 'talos-app': foreign } }) })
    const before = tree(dir)
    const r = await run(['adopt', '--agent-dir', dir, '--yes'])
    expect(r.code).toBe(3)
    expect(r.err).toContain(clone)
    expect(r.err).toContain('--repoint')
    expect(tree(dir)).toEqual(before)
    const dry = await run(['adopt', '--agent-dir', dir, '--dry-run'])
    expect(dry.code).toBe(3)
    expect(tree(dir)).toEqual(before)
  })

  it('writes the form that turns off .env and bunfig.toml loading, and rewrites this clone’s older entry without asking', async () => {
    const h = tmp('adopt-home-')
    const old = {
      command: process.execPath,
      args: ['run', '--cwd', BRIDGE_DIR, '--silent', 'start'],
      env: { TALOS_APP_HOME: h },
    }
    const dir = ownerFolder({ '.mcp.json': JSON.stringify({ mcpServers: { 'talos-app': old } }) })
    const r = await run(['adopt', '--agent-dir', dir, '--yes'], { home: h })
    expect(r.code).toBe(0)
    expect(mcpOf(dir).mcpServers['talos-app'].args).toEqual([
      '--no-env-file',
      `--config=${BRIDGE_DIR}/bunfig.toml`,
      `${BRIDGE_DIR}/src/server.ts`,
    ])
  })
})

describe('talos-app adopt: app-catalog hooks', () => {
  it('with a catalog it adds the hooks to .claude/settings.local.json, keeps foreign hooks, and changes only the two files', async () => {
    const home = tmp('adopt-home-')
    await approvedFixture(home)
    const foreignHook = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] }, model: 'x' }
    const dir = ownerFolder({ '.claude/settings.local.json': JSON.stringify(foreignHook) })
    const before = tree(dir)
    const r = await run(['adopt', '--agent-dir', dir, '--yes'], { home })
    expect(r.code).toBe(0)
    expect(changed(before, tree(dir))).toEqual(['.claude/settings.local.json', '.mcp.json'])
    const s = JSON.parse(readFileSync(join(dir, '.claude', 'settings.local.json'), 'utf8'))
    expect(s.hooks.Stop[0].hooks[0].command).toBe('echo mine')
    expect(s.hooks.PreToolUse).toBeDefined()
    expect(s.model).toBe('x')
  })

  it('an unreadable settings.local.json stops the whole adopt before .mcp.json is written', async () => {
    const home = tmp('adopt-home-')
    await approvedFixture(home)
    const dir = ownerFolder({ '.claude/settings.local.json': '{ nope' })
    const before = tree(dir)
    const r = await run(['adopt', '--agent-dir', dir, '--yes'], { home })
    expect(r.code).toBe(1)
    expect(r.err).toContain('settings.local.json')
    expect(tree(dir)).toEqual(before)
  })
})

describe('talos-app adopt: refusals and the terminal gate', () => {
  it('a folder that is missing, a file, or the home folder is refused', async () => {
    const home = tmp('adopt-user-')
    const file = join(tmp('adopt-agent-'), 'afile')
    writeFileSync(file, 'x')
    expect((await run(['adopt', '--agent-dir', join(home, 'nope'), '--yes'])).code).toBe(1)
    expect((await run(['adopt', '--agent-dir', file, '--yes'])).code).toBe(1)
    const r = await run(['adopt', '--agent-dir', home, '--yes'], { userHome: home })
    expect(r.code).toBe(1)
    expect(readdirSync(home)).toEqual([])
  })

  it('without a terminal (the agent, since 2026-11-14 when the owner asks): --yes adopts; without --yes it asks and writes nothing unanswered', async () => {
    const dir = ownerFolder()
    const before = tree(dir)
    const r = await run(['adopt', '--agent-dir', dir, '--yes'], { terminal: false, answers: [] })
    expect(r.code, r.err).toBe(0)
    expect(r.err).not.toContain('only runs in Terminal')
    expect(tree(dir)).not.toEqual(before)
    const dir2 = ownerFolder()
    const before2 = tree(dir2)
    const r2 = await run(['adopt', '--agent-dir', dir2], { terminal: false, answers: ['n'] })
    expect(r2.err).not.toContain('only runs in Terminal')
    expect(tree(dir2)).toEqual(before2)
  })
})

describe('talos-app adopt: links and failed writes', () => {
  const withCatalog = async () => {
    const home = tmp('adopt-home-')
    await approvedFixture(home)
    return home
  }

  it('a .claude folder, settings.local.json or .mcp.json that is a link is refused, and nothing outside the folder is written', async () => {
    const home = await withCatalog()
    for (const make of [
      (dir: string, out: string) => {
        rmSync(join(dir, '.claude'), { recursive: true })
        symlinkSync(out, join(dir, '.claude'))
      },
      (dir: string, out: string) => {
        writeFileSync(join(out, 'settings.local.json'), '{}')
        symlinkSync(join(out, 'settings.local.json'), join(dir, '.claude', 'settings.local.json'))
      },
      (dir: string, out: string) => {
        writeFileSync(join(out, 'real.json'), '{}')
        symlinkSync(join(out, 'real.json'), join(dir, '.mcp.json'))
      },
    ]) {
      const dir = ownerFolder()
      const outside = tmp('adopt-outside-')
      make(dir, outside)
      const outsideBefore = tree(outside)
      const before = tree(dir)
      const r = await run(['adopt', '--agent-dir', dir, '--yes'], { home })
      expect(r.code).toBe(1)
      expect(r.err).toContain('link')
      expect(tree(outside)).toEqual(outsideBefore)
      expect(tree(dir)).toEqual(before)
    }
  })
})
