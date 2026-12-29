// What the project settings a thread session loads may carry (worker/project-settings.ts, from the one table in
// packages/protocol/tables/thread-folder-settings.json), which folders those are (its own and its git root), and the deny rules
// that keep a session's file tools off every settings file it loads (worker-policy.ts settingsFileDenyRules). Temp folders only.
import { afterEach, describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { THREAD_FOLDER_ALLOWED_ENV } from '@talos-app/protocol'
import { recheckSettings } from '../../src/hub/settings-recheck.ts'
import { settingsFileDenyRules, settingsFileRules } from '../../src/supervisor/worker-policy.ts'
import {
  FIX,
  gitRoots,
  projectSettingsProblem,
  sessionSettingsFolders,
  sessionSettingsProblem,
} from '../../src/worker/project-settings.ts'

const dirs: string[] = []
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-projset-')))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      chmodSync(join(d, '.claude', 'settings.json'), 0o600)
    } catch {}
    rmSync(d, { recursive: true, force: true })
  }
})
const write = (d: string, files: { shared?: unknown; local?: unknown; raw?: string }) => {
  mkdirSync(join(d, '.claude'), { recursive: true })
  if (files.shared !== undefined) writeFileSync(join(d, '.claude', 'settings.json'), JSON.stringify(files.shared))
  if (files.raw !== undefined) writeFileSync(join(d, '.claude', 'settings.json'), files.raw)
  if (files.local !== undefined) writeFileSync(join(d, '.claude', 'settings.local.json'), JSON.stringify(files.local))
  return d
}
const folder = (files: { shared?: unknown; local?: unknown; raw?: string }) => write(tmp(), files)

describe('a thread folder’s project settings: allow-lists, never deny-lists', () => {
  it('none, or plain preferences, deny/ask rules and Claude Code’s own tunables: fit', () => {
    expect(projectSettingsProblem(tmp(), false)).toBeNull()
    expect(
      projectSettingsProblem(
        folder({
          shared: {
            model: 'sonnet',
            env: { BASH_DEFAULT_TIMEOUT_MS: '600000', MAX_THINKING_TOKENS: '8000', DISABLE_PROMPT_CACHING: 1 },
            permissions: { deny: ['Read(./.env)'], ask: ['Bash(git push:*)'] },
          },
        }),
        false,
      ),
    ).toBeNull()
  })
  it('every env key off the list is refused, in every folder (the agent folder too), naming the file, key and fix', () => {
    // what the reviews ran code with before the hook's clean environment, and what is merely unknown: the same answer
    for (const key of [
      'CLAUDE_CODE_SHELL_PREFIX',
      'GCONV_PATH',
      'LC_ALL',
      'OUTPUT_CHARSET',
      'SHLVL',
      'LD_PRELOAD',
      'LD_AUDIT',
      'DYLD_INSERT_LIBRARIES',
      'BASH_ENV',
      'BASH_FUNC_exec%%',
      '__BASH_FUNC<exec>()',
      'ENV',
      'SHELLOPTS',
      'PS4',
      'PYTHONPATH',
      'TALOS_APP_HOME',
      'CLAUDE_CONFIG_DIR',
      'PATH',
      'NODE_OPTIONS',
      'SOMETHING_NEW',
    ]) {
      expect(THREAD_FOLDER_ALLOWED_ENV.has(key), key).toBe(false)
      for (const agent of [false, true]) {
        const d = folder({ local: { env: { [key]: 'x' } } })
        const why = projectSettingsProblem(d, agent)
        expect(why, key).toContain(join(d, '.claude', 'settings.local.json'))
        expect(why, key).toContain('in env, which a thread session may not set')
        expect(why, key).toEndWith(`: ${FIX}`)
      }
    }
  })
  it('outside the agent folder, permissions may only take away: allow or more folders are refused', () => {
    // defaultMode is allowed: the session's own --settings names Main's mode and outranks the folder's
    expect(
      projectSettingsProblem(folder({ shared: { permissions: { defaultMode: 'acceptEdits' } } }), false),
    ).toBeNull()
    for (const p of [{ allow: ['Bash'] }, { additionalDirectories: ['/'] }, { disableBypassPermissionsMode: 'x' }]) {
      const key = Object.keys(p)[0] as string
      expect(projectSettingsProblem(folder({ shared: { permissions: p } }), false), key).toContain(
        `has permissions ${key}`,
      )
    }
  })
})

describe('the folders a session loads project settings from: its own, and its repo roots (Claude Code loads the canonical one)', () => {
  const folders = (f: string, agent = '/not/the/agent') => {
    const r = sessionSettingsFolders(f, agent)
    if (!('folders' in r)) throw new Error(r.problem)
    return r.folders
  }
  it('a worktree: its .git file is followed (gitdir, commondir) to the main checkout, whose settings are checked too', () => {
    const main = tmp()
    mkdirSync(join(main, '.git', 'worktrees', 'w'), { recursive: true })
    writeFileSync(join(main, '.git', 'worktrees', 'w', 'commondir'), '../..\n')
    const wt = tmp()
    writeFileSync(join(wt, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'w')}\n`)
    expect(gitRoots(wt)).toEqual({ roots: [wt, main, join(main, '.git')] })
    write(main, { local: { env: { CLAUDE_CODE_SHELL_PREFIX: '/x' } } })
    expect(sessionSettingsProblem(folders(wt))).toContain(join(main, '.claude', 'settings.local.json'))
  })
  it('the review’s B1b: a link anywhere on the pointer’s way is refused (Claude Code resolves it lexically, not through it)', () => {
    // c3: the folder's .git is a link to the real admin folder
    const f = tmp()
    mkdirSync(join(f, 'e', 'x', 'worktrees', 'w'), { recursive: true })
    mkdirSync(join(f, 'sub'))
    symlinkSync(join(f, 'e', 'x'), join(f, 'sub', '.git'))
    const wt = join(f, 'wt')
    mkdirSync(wt)
    writeFileSync(join(wt, '.git'), `gitdir: ${join(f, 'sub', '.git', 'worktrees', 'w')}\n`)
    expect(gitRoots(wt)).toMatchObject({ problem: expect.stringContaining('cannot be followed') })
    // c4: the worktree's admin folder is a link elsewhere, so `commondir` would land somewhere else lexically
    const g = tmp()
    mkdirSync(join(g, 'e', 'deep', 'er'), { recursive: true })
    writeFileSync(join(g, 'e', 'deep', 'er', 'commondir'), '../..\n')
    mkdirSync(join(g, 'sub', '.git', 'worktrees'), { recursive: true })
    symlinkSync(join(g, 'e', 'deep', 'er'), join(g, 'sub', '.git', 'worktrees', 'w'))
    const wt2 = join(g, 'wt')
    mkdirSync(wt2)
    writeFileSync(join(wt2, '.git'), `gitdir: ${join(g, 'sub', '.git', 'worktrees', 'w')}\n`)
    expect(gitRoots(wt2)).toMatchObject({ problem: expect.stringContaining('cannot be followed') })
  })
  it('a FIFO, a device or a file over 256 KB at a settings path is refused without being read (it would stall the bridge)', () => {
    const d = tmp()
    mkdirSync(join(d, '.claude'))
    execFileSync('mkfifo', [join(d, '.claude', 'settings.json')])
    expect(projectSettingsProblem(d, false)).toContain('is not a plain file of at most 256 KB')
    const e = tmp()
    mkdirSync(join(e, '.claude'))
    symlinkSync('/dev/zero', join(e, '.claude', 'settings.local.json'))
    expect(projectSettingsProblem(e, false)).toContain('is not a plain file of at most 256 KB')
    const f = folder({ raw: `{"model":"${'x'.repeat(1024 * 1024)}"}` })
    expect(projectSettingsProblem(f, false)).toContain('is not a plain file of at most 256 KB')
  })
})

describe('no file-tool edit of a settings file a session loads', () => {
  it('each folder’s whole .claude, .mcp.json and .env files, each config folder’s settings, skills, commands, agents', () => {
    const rules = settingsFileDenyRules(['/w/trip', '/w/agent'], ['/h/.claude'], ['/h/.claude.json'])
    for (const tool of ['Edit']) {
      for (const f of ['/w/trip', '/w/agent'])
        for (const p of ['.claude', '.claude/**', '.mcp.json', '.env*']) expect(rules).toContain(`${tool}(/${f}/${p})`)
      for (const p of [
        'settings.json',
        'settings.local.json',
        'skills/**',
        'commands/**',
        'agents/**',
        'plugins/**',
        'hooks/**',
        'CLAUDE.md',
        'rules/**',
        'output-styles/**',
        'workflows/**',
        'routines/**',
      ])
        expect(rules).toContain(`${tool}(//h/.claude/${p})`)
      expect(rules).toContain(`${tool}(//h/.claude.json)`)
    }
    expect(rules).toHaveLength(2 * 4 + 12 + 1)
  })
  it('a script a config folder’s own settings run is denied, fence on or off, and the rest is as it was', () => {
    const c = tmp()
    mkdirSync(join(c, 'skills', 'h'), { recursive: true })
    writeFileSync(
      join(c, 'settings.json'),
      JSON.stringify({
        hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: `bash ${c}/skills/h/run.sh --x` }] }] },
      }),
    )
    const none = tmp()
    const tools = ['Edit']
    const script = tools.map((t) => `${t}(/${c}/skills/h/run.sh)`)
    const base = settingsFileDenyRules([], [none], [], '/home/nobody')
    // a config folder with no hooks: exactly the rules as before (no script rules)
    expect(base.some((r) => r.includes('run.sh'))).toBe(false)
    const on = settingsFileRules([], [c], [], { home: '/home/nobody' })
    const off = settingsFileRules([], [c], [], { home: '/home/nobody', fenceOff: true })
    for (const r of script) {
      expect(on.deny).toContain(r)
      expect(off.deny).toContain(r)
      expect(off.ask).not.toContain(r)
    }
    // with the fence on, the script rules are the only addition to the rules of a folder with no hooks
    const bare = settingsFileDenyRules([], [tmp()], [], '/home/nobody').length
    expect(on.deny).toHaveLength(bare + script.length)
  })
})

describe('the check at each request: the folders a start recorded, as recorded', () => {
  it('the check at each request compares the strings a start recorded: a folder that now resolves elsewhere is new', () => {
    const real = tmp()
    mkdirSync(join(real, '.claude'))
    writeFileSync(join(real, '.claude', 'settings.json'), '{}')
    // a start records real paths: the same folder is the same folder
    expect(recheckSettings({ v: 1, folders: [{ folder: real, agent_folder: true }], sources: null })).toBeNull()
    // a recorded path that resolves elsewhere (a link swapped in since the start) is never taken for the folder it was
    const via = join(tmp(), 'via')
    symlinkSync(real, via)
    expect(recheckSettings({ v: 1, folders: [{ folder: via, agent_folder: true }], sources: null })).toContain(
      'which its start did not check',
    )
  })
})
