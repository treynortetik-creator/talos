// What an old install leaves in an agent folder that stops the agent, and what adopt and repair-agent-folder say and do about it:
// guard hooks that name a gone bun or clone (S1), an old kit that is not taken for one (M1), a talos-app server that cannot start
// (M2), a second start beside the Talos app (M3), a phone pairing that would be dropped (M6).

import { dlopen, FFIType } from 'bun:ffi'
import { describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { t } from '@talos-app/testkit'
import { type CliIO, runCli } from '../src/cli-main.ts'
import { loadEnv } from '../src/config.ts'
import { fdPathFromLsof, fdPathSeams, lsofEnv, lsofPath } from '../src/fd-path.ts'
import { GUARD_HOOK_GONE_JSON, hookCommand, type runInstallGuards } from '../src/guards/install.ts'
import type { runGuardsRefresh } from '../src/guards/refresh.ts'
import { KIT_HOOK_COMMAND_HASHES } from '../src/kit-hook-commands.ts'
import { hasTalosKit } from '../src/kit-marker.ts'
import { installMcp, mcpEntry, mcpProtectedRoots } from '../src/mcp-config.ts'
import { repairAgentFolder, stalePidFiles } from '../src/repair-agent-folder.ts'
import {
  backupChecked,
  backupFileChecked,
  closeChecked,
  isProblem,
  openChecked,
  safeSeams,
  writeThrough,
} from '../src/safe-settings.ts'
import {
  guardHookInfo,
  hookProblem,
  redactCommand,
  removeStaleHooks,
  settingsWriteProblem,
  staleHooks,
} from '../src/stale-hooks.ts'
import { tmp } from './apps/helpers.ts'

const REPO = resolve(import.meta.dir, '..', '..', '..')
const OLD_CLONE = '/home/alex/gone/talos-app'
const DEAD = 4_000_000 // far above any live pid here

/** Every command of the kit template as it is today (its hooks and its status line that run a script under hooks/). */
const TEMPLATE = JSON.parse(readFileSync(join(REPO, 'kit', 'templates', 'dot-claude', 'settings.json'), 'utf8')) as {
  statusLine?: { command?: string }
  hooks?: Record<string, { hooks?: { command?: string }[] }[]>
}
const KIT_NOW = [
  TEMPLATE.statusLine?.command,
  ...Object.values(TEMPLATE.hooks ?? {}).flatMap((gs) => gs.flatMap((g) => (g.hooks ?? []).map((h) => h.command))),
].filter((c): c is string => typeof c === 'string' && /hooks\/[\w.-]+\.(?:py|sh)/.test(c))
const KIT_CHAN = KIT_NOW.find((c) => c.includes('hooks/channel-debt.py')) as string
const KIT_SESSION = KIT_NOW.find((c) => c.includes('hooks/session-start.py')) as string
const staleGuard = hookCommand(
  '/home/alex/gone/bin/bun',
  OLD_CLONE,
  '/home/alex/.config/talos/app/guards/guards.json',
  'abc123',
)
// a second guard hook of an old install (another bun and hash), for settings.local.json
const goneTalos = hookCommand(
  '/home/alex/gone2/bin/bun',
  OLD_CLONE,
  '/home/alex/.config/talos/app/guards/guards.json',
  'def456',
)
const GOOD = 'python3 "$CLAUDE_PROJECT_DIR/hooks/session-start.py"'
const OWNER_ECHO = 'echo "my own hook"'

const withEnv = async <T>(vars: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> => {
  const saved: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

type Folder = { dir: string; home: string; userHome: string }
function folder(): Folder {
  const dir = tmp('stale-agent-')
  const home = tmp('stale-home-')
  const userHome = tmp('stale-user-')
  mkdirSync(join(dir, 'hooks'))
  mkdirSync(join(dir, '.claude'))
  writeFileSync(join(dir, 'hooks', 'session-start.py'), '# kit hook\n')
  const settings = {
    permissions: { allow: ['Bash(my-own-tool:*)'] },
    hooks: {
      PreToolUse: [
        { matcher: 'Bash|Write|Edit', hooks: [{ type: 'command', command: staleGuard }] },
        { matcher: 'Bash', hooks: [{ type: 'command', command: OWNER_ECHO }] },
      ],
      SessionStart: [{ hooks: [{ type: 'command', command: GOOD }] }],
    },
  }
  writeFileSync(join(dir, '.claude', 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`)
  writeFileSync(
    join(dir, '.claude', 'settings.local.json'),
    `${JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: goneTalos }] }] }, theme: 'dark' }, null, 2)}\n`,
  )
  return { dir, home, userHome }
}
const envFor = (f: Folder) => loadEnv({ TALOS_APP_HOME: f.home, PATH: process.env.PATH, HOME: f.userHome })
const deps = (f: Folder) => ({ userHome: f.userHome, kitHome: join(f.userHome, 'none') })

function cli(argv: string[], f: Folder) {
  const out: string[] = []
  const err: string[] = []
  const io: CliIO = {
    isTerminal: false,
    out: (l) => void out.push(l),
    err: (l) => void err.push(l),
    prompt: async () => 'n',
    sleep: async () => {},
    now: () => Date.now(),
  }
  return runCli(argv, io, { TALOS_APP_HOME: f.home, PATH: process.env.PATH, HOME: f.userHome }).then((code) => ({
    code,
    out: out.join('\n'),
    err: err.join('\n'),
  }))
}

describe('S1: hooks that cannot run', () => {
  it('lists the guard hook of a gone clone and a gone bun, in both files, and not the ones that can run', () => {
    const f = folder()
    const found = staleHooks(f.dir)
    expect(found.map((h) => `${h.file} ${h.event}`)).toEqual([
      '.claude/settings.json PreToolUse',
      '.claude/settings.local.json PreToolUse',
    ])
    expect(found[0]?.command).toBe(staleGuard)
    expect(found[1]?.command).toBe(goneTalos)
    expect(found.every((h) => h.removable)).toBe(true)
  })

  it('a hook that names a script of the folder that is gone is listed; one that names a script that is there is not', () => {
    const f = folder()
    const s = JSON.parse(readFileSync(join(f.dir, '.claude', 'settings.json'), 'utf8'))
    s.hooks.Stop = [
      {
        hooks: [
          { type: 'command', command: KIT_CHAN },
          { type: 'command', command: KIT_SESSION },
        ],
      },
    ]
    writeFileSync(join(f.dir, '.claude', 'settings.json'), JSON.stringify(s))
    const found = staleHooks(f.dir).filter((h) => h.event === 'Stop')
    expect(found).toHaveLength(1)
    expect(found[0]?.removable).toBe(true)
    expect(found[0]?.note).toContain('hooks/channel-debt.py')
  })

  it(
    'repair lists them in stale_hooks without --yes (exit 10, nothing written), and --yes removes only them, with a .bak each',
    () => {
      const f = folder()
      const before = {
        a: readFileSync(join(f.dir, '.claude', 'settings.json'), 'utf8'),
        b: readFileSync(join(f.dir, '.claude', 'settings.local.json'), 'utf8'),
      }
      const dry = repairAgentFolder(envFor(f), f.dir, false, deps(f))
      expect(dry.code).toBe(10)
      expect(dry.result.stale_hooks).toHaveLength(2)
      expect(dry.result.would_change.join('|')).toContain('hooks')
      expect(readFileSync(join(f.dir, '.claude', 'settings.json'), 'utf8')).toBe(before.a)
      expect(readFileSync(join(f.dir, '.claude', 'settings.local.json'), 'utf8')).toBe(before.b)

      const done = repairAgentFolder(envFor(f), f.dir, true, deps(f))
      expect(done.code, done.result.why).toBe(0)
      const s = JSON.parse(readFileSync(join(f.dir, '.claude', 'settings.json'), 'utf8'))
      expect(s.permissions).toEqual({ allow: ['Bash(my-own-tool:*)'] })
      const commands = Object.values(s.hooks as Record<string, { hooks: { command: string }[] }[]>)
        .flat()
        .flatMap((g) => g.hooks.map((h) => h.command))
      expect(commands).not.toContain(staleGuard)
      expect(commands).toContain(OWNER_ECHO)
      expect(commands).toContain(GOOD)
      const local = JSON.parse(readFileSync(join(f.dir, '.claude', 'settings.local.json'), 'utf8'))
      expect(local.theme).toBe('dark')
      expect(local.hooks).toEqual({})
      const baks = readdirSync(join(f.dir, '.claude')).filter((n) => n.includes('.bak-'))
      expect(baks).toHaveLength(2)
      expect(
        readFileSync(join(f.dir, '.claude', baks.find((n) => n.startsWith('settings.json')) as string), 'utf8'),
      ).toBe(before.a)

      const again = repairAgentFolder(envFor(f), f.dir, true, deps(f))
      expect(again.code).toBe(0)
      expect(again.result.changed).toEqual([])
      expect(again.result.stale_hooks).toEqual([])
    },
    t(60_000),
  )

  it('removeStaleHooks takes out exactly what it is given', () => {
    const f = folder()
    const [first] = staleHooks(f.dir)
    expect(removeStaleHooks(f.dir, first ? [first] : [])).toEqual(['.claude/settings.json'])
    expect(staleHooks(f.dir).map((h) => h.file)).toEqual(['.claude/settings.local.json'])
  })

  it('adopt --dry-run lists them too, and with --exit-plan exits 10 (it would change something)', async () => {
    const f = folder()
    const r = await cli(['adopt', '--agent-dir', f.dir, '--dry-run', '--exit-plan'], f)
    expect(r.code, r.out + r.err).toBe(10)
    expect(r.out).toContain('stale hook in .claude/settings.json (PreToolUse)')
    expect(r.out).toContain('stale hook in .claude/settings.local.json (PreToolUse)')
    expect(r.out).toContain('talos-app repair-agent-folder removes the stale ones')
    // without the flag a dry run exits as it always did (the app before the change reads only 0 and 3)
    const old = await cli(['adopt', '--agent-dir', f.dir, '--dry-run'], f)
    expect(old.code, old.out + old.err).toBe(0)
    expect(readFileSync(join(f.dir, '.claude', 'settings.local.json'), 'utf8')).toContain('gone/talos-app')
  })
})

describe('M1: an old kit is a kit', () => {
  it('a VERSION file with one of the kit files beside it is a kit; a VERSION file and hooks/ alone are not', () => {
    const a = tmp('stale-kit-a-')
    writeFileSync(join(a, 'VERSION'), '1.1.0\n')
    mkdirSync(join(a, 'hooks'))
    expect(hasTalosKit(a)).toBe(false)
    writeFileSync(join(a, 'SETUP-INTERVIEW.md'), '# setup\n')
    expect(hasTalosKit(a)).toBe(true)
    const b = tmp('stale-kit-b-')
    writeFileSync(join(b, 'VERSION'), '1.1.0\n')
    mkdirSync(join(b, 'hooks'))
    writeFileSync(join(b, 'hooks', '_talos_common.py'), '# x\n')
    expect(hasTalosKit(b)).toBe(true)
    // the same marker as install.sh's is_v1_kit: hooks/ is part of it
    const c = tmp('stale-kit-c-')
    writeFileSync(join(c, 'VERSION'), '1.1.0\n')
    writeFileSync(join(c, 'SETUP-INTERVIEW.md'), '# setup\n')
    expect(hasTalosKit(c)).toBe(false)
  })

  it('adopt names it as kit 1.x with its VERSION, so the upgrade is offered, and does not record it as a plain folder', async () => {
    const f = folder()
    writeFileSync(join(f.dir, 'VERSION'), '1.1.0\n')
    writeFileSync(join(f.dir, 'APPLE-NOTES.md'), '# notes\n')
    const r = await cli(['adopt', '--agent-dir', f.dir, '--yes'], f)
    expect(r.out).toContain('kit 1.x install (1.1.0)')
    expect(r.out).toContain('upgrade.sh')
    expect(existsSync(join(f.home, 'plain-folders.json'))).toBe(false)
  })
})

describe('M2: a talos-app server that cannot start is not a connected folder', () => {
  const entryOf = (f: Folder) => JSON.parse(readFileSync(join(f.dir, '.mcp.json'), 'utf8')).mcpServers['talos-app']
  const write = (f: Folder, e: unknown) =>
    writeFileSync(join(f.dir, '.mcp.json'), JSON.stringify({ mcpServers: { 'talos-app': e } }))

  it('a dead bun and the older run --cwd form both say so and exit 10; a current entry exits 0', async () => {
    const f = folder()
    const bridge = join(REPO, 'apps', 'bridge')
    write(f, {
      command: '/home/alex/gone/bin/bun',
      args: ['--no-env-file', `--config=${bridge}/bunfig.toml`, `${bridge}/src/server.ts`],
      env: { TALOS_APP_HOME: f.home },
    })
    const dead = await cli(['adopt', '--agent-dir', f.dir, '--dry-run', '--exit-plan'], f)
    expect(dead.code, dead.out + dead.err).toBe(10)
    expect(dead.out).toContain('is stale: it runs /home/alex/gone/bin/bun, and that program is not there')

    write(f, {
      command: process.execPath,
      args: ['run', '--cwd', bridge, '--silent', 'src/server.ts'],
      env: { TALOS_APP_HOME: f.home },
    })
    const old = await cli(['adopt', '--agent-dir', f.dir, '--dry-run', '--exit-plan'], f)
    expect(old.code, old.out + old.err).toBe(10)
    expect(old.out).toContain('is stale: it is the older form')

    // repair writes the current form; then adopt's dry run has nothing to say
    const r = repairAgentFolder(envFor(f), f.dir, true, deps(f))
    expect(r.code, r.result.why).toBe(0)
    expect(entryOf(f).args[0]).toBe('--no-env-file')
    for (const h of staleHooks(f.dir)) expect(h).toBeUndefined()
    const ok = await cli(['adopt', '--agent-dir', f.dir, '--dry-run', '--exit-plan'], f)
    expect(ok.code, ok.out + ok.err).toBe(0)
    expect(ok.out).not.toContain('is stale')
  })
})

describe('M3: start-talos.sh', () => {
  it('repair adds nothing to start-talos.sh (talos-app start refuses on its own): a launcher that names this clone is left byte for byte', () => {
    const f = folder()
    const launch = join(f.dir, 'start-talos.sh')
    const text = `#!/usr/bin/env bash\n# Written by the Talos install.sh. Re-run ./install.sh to refresh it; delete it any time.\n# talos-clone: ${REPO}\nexport MY_OWN=1 # mine\necho reached\n`
    writeFileSync(launch, text)
    chmodSync(launch, 0o755)
    const r = repairAgentFolder(envFor(f), f.dir, true, deps(f))
    expect(r.code, r.result.why).toBe(0)
    expect(readFileSync(launch, 'utf8')).toBe(text)
    expect(readdirSync(f.dir).filter((n) => n.startsWith('start-talos.sh.'))).toEqual([])
  })
})

describe('M6: a phone pairing that would be dropped', () => {
  it('an entry with its own TALOS_APP_HOME says so in the JSON and the plan; the app home itself does not', async () => {
    const f = folder()
    const other = tmp('stale-otherhome-')
    const bridge = join(REPO, 'apps', 'bridge')
    const entry = (h: string) => ({
      command: process.execPath,
      args: ['--no-env-file', `--config=${bridge}/bunfig.toml`, `${bridge}/src/server.ts`],
      env: { TALOS_APP_HOME: h },
    })
    writeFileSync(join(f.dir, '.mcp.json'), JSON.stringify({ mcpServers: { 'talos-app': entry(other) } }))
    const dry = repairAgentFolder(envFor(f), f.dir, false, deps(f))
    expect(dry.result.drops_pairing).toBe(true)
    expect(dry.result.pairing_note).toContain(other)
    expect(dry.result.pairing_note).toContain('pair the phone again')
    const a = await cli(['adopt', '--agent-dir', f.dir, '--dry-run', '--repoint'], f)
    expect(a.out).toContain('holds a phone pairing')
    writeFileSync(join(f.dir, '.mcp.json'), JSON.stringify({ mcpServers: { 'talos-app': entry(f.home) } }))
    const same = repairAgentFolder(envFor(f), f.dir, false, deps(f))
    expect(same.result.drops_pairing).toBe(false)
    expect(same.result.pairing_note).toBe('')
  })
})

describe('only hooks Talos wrote are removed', () => {
  const dir = () => {
    const d = tmp('stale-owner-')
    mkdirSync(join(d, 'hooks'))
    return d
  }

  it("an owner's hooks are not stale: an unrelated /apps/bridge/ path, a guarded program, a path in an output", () => {
    const d = dir()
    const shop = join(tmp('stale-shop-'), 'apps', 'bridge')
    mkdirSync(shop, { recursive: true })
    writeFileSync(join(shop, 'lint.py'), 'print(1)\n')
    for (const c of [
      `python3 ${join(shop, 'lint.py')}`,
      '[ -x /opt/tools/notify.sh ] && /opt/tools/notify.sh || true',
      'test -f /opt/me/maybe.py && python3 /opt/me/maybe.py; exit 0',
      'cd $CLAUDE_PROJECT_DIR && ./hooks/fmt.sh',
      'bash hooks/mine.sh',
      'npx prettier --write /dev/stdin',
      'echo "/tmp/log.js" >> /tmp/x',
      'command -v /opt/x/tool >/dev/null && /opt/x/tool',
    ])
      expect(hookProblem(c, d), c).toBeUndefined()
  })

  it("an owner's hook that runs a program that is gone is listed with removable:false and a note, never removed", () => {
    const f = folder()
    const c = '/gone/.bun/bin/bun /gone/x.ts'
    writeFileSync(
      join(f.dir, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: c }] }] }, theme: 'dark' }),
    )
    rmSync(join(f.dir, '.claude', 'settings.local.json'))
    const found = staleHooks(f.dir)
    expect(found).toHaveLength(1)
    expect(found[0]?.removable).toBe(false)
    expect(found[0]?.note).toContain('not a Talos hook')
    const r = repairAgentFolder(envFor(f), f.dir, true, deps(f))
    expect(r.result.stale_hooks).toHaveLength(1)
    // the owner's hook is still there (the repair may add the kit's own hooks beside it)
    expect(readFileSync(join(f.dir, '.claude', 'settings.json'), 'utf8')).toContain(c)
    // and removeStaleHooks refuses it even when handed it
    expect(removeStaleHooks(f.dir, found)).toEqual([])
  })

  it("a hook that runs Talos's own gone file is listed, never removable; one in another clone that exists is not listed", () => {
    const d = dir()
    // an owner's script under some other /apps/bridge/ folder that is gone is not Talos's file: listed, never removable
    expect(hookProblem('python3 /srv/shop/apps/bridge/lint.py', d)?.removable).toBe(false)
    // a hook that runs Talos's own gone file is listed, but it is not one of the commands Talos writes exactly: never removable
    expect(hookProblem('bun /home/alex/gone/talos-app/apps/bridge/src/cli.ts hook x', d)?.removable).toBe(false)
    const other = tmp('stale-otherclone-')
    mkdirSync(join(other, 'apps', 'bridge', 'src'), { recursive: true })
    writeFileSync(join(other, 'apps', 'bridge', 'src', 'cli.ts'), '// x\n')
    expect(hookProblem(`bun ${other}/apps/bridge/src/cli.ts hook x`, d)).toBeUndefined()
  })

  it('a settings file that is a link is written through the link; the link stays, the backup holds the target content', () => {
    const f = folder()
    const dot = tmp('stale-dotfiles-')
    const target = join(dot, 'local.json')
    const content = `${JSON.stringify({ permissions: { allow: ['Bash(ls:*)'] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: staleGuard }] }] } }, null, 2)}\n`
    writeFileSync(target, content)
    rmSync(join(f.dir, '.claude', 'settings.local.json'))
    symlinkSync(target, join(f.dir, '.claude', 'settings.local.json'))
    const r = repairAgentFolder(envFor(f), f.dir, true, deps(f))
    expect(r.code, r.result.why).toBe(0)
    expect(lstatSync(join(f.dir, '.claude', 'settings.local.json')).isSymbolicLink()).toBe(true)
    const after = JSON.parse(readFileSync(target, 'utf8'))
    expect(after.permissions).toEqual({ allow: ['Bash(ls:*)'] })
    expect(after.hooks).toEqual({})
    // the copy is kept beside the real file (the link's target), never by a path that a link could move
    const bak = readdirSync(dot).find((n) => n.startsWith('local.json.bak-')) as string
    expect(readFileSync(join(dot, bak), 'utf8')).toBe(content)
  })

  it('a settings file that links into the Talos home (or the Claude config folder) is listed with removable:false and a note: the plan does not promise a removal that would fail', () => {
    const f = folder()
    const target = join(f.home, 'evil.json')
    writeFileSync(
      target,
      `${JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: staleGuard }] }] } })}\n`,
    )
    rmSync(join(f.dir, '.claude', 'settings.local.json'))
    symlinkSync(target, join(f.dir, '.claude', 'settings.local.json'))
    const before = readFileSync(target, 'utf8')
    const found = staleHooks(f.dir, f.home).filter((h) => h.file === '.claude/settings.local.json')
    expect(found).toHaveLength(1)
    expect(found[0]?.removable).toBe(false)
    expect(found[0]?.note).toContain('never writes')
    const dry = repairAgentFolder(envFor(f), f.dir, false, deps(f))
    expect(
      dry.result.stale_hooks.filter((h) => h.file === '.claude/settings.local.json').every((h) => !h.removable),
    ).toBe(true)
    const r = repairAgentFolder(envFor(f), f.dir, true, deps(f))
    expect(r.code, r.result.why).toBe(0)
    expect(readFileSync(target, 'utf8')).toBe(before)
    // handed the hook anyway, the removal still refuses to write there
    const forced = staleHooks(f.dir, f.home).map((h) => ({ ...h, removable: true }))
    expect(() => removeStaleHooks(f.dir, forced, f.home)).toThrow('never writes')
  })

  it("only the kit template's own forms are kit hooks: every command of the real template, and not an arbitrary d=", () => {
    const d = dir()
    const template = JSON.parse(
      readFileSync(join(REPO, 'kit', 'templates', 'dot-claude', 'settings.json'), 'utf8'),
    ) as {
      statusLine?: { command?: string }
      hooks?: Record<string, { hooks?: { command?: string }[] }[]>
    }
    const commands = [
      template.statusLine?.command,
      ...Object.values(template.hooks ?? {}).flatMap((gs) => gs.flatMap((g) => (g.hooks ?? []).map((h) => h.command))),
    ].filter((c): c is string => typeof c === 'string' && /hooks\/[\w.-]+\.(?:py|sh)/.test(c))
    expect(commands.length).toBeGreaterThan(3)
    // none of the template's scripts is in this folder's hooks/, so each is a kit hook with its script gone
    for (const c of commands) expect(hookProblem(c, d)?.removable, c).toBe(true)
    const own = 'd="/srv/mine"; f="$d/hooks/gone.py"; [ -f "$f" ] || exit 0; python3 "$f"'
    expect(hookProblem(own, d)).toBeUndefined()
    expect(hookProblem('d="${SOMETHING:-/x}"; f="$d/hooks/gone.py"; python3 "$f"', d)).toBeUndefined()
  })
})

describe('R1-1: a link on a folder above the settings file', () => {
  it('a .claude that links into the Talos home or the Claude config folder is never written: hooks listed removable:false, the kit merge refuses too, no .bak there', async () => {
    for (const into of ['talos-home', 'claude-config']) {
      const f = folder()
      const target = into === 'talos-home' ? join(f.home, 'somewhere') : tmp('stale-claudecfg-')
      mkdirSync(target, { recursive: true })
      const text = `${JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: staleGuard }] }] } }, null, 2)}\n`
      writeFileSync(join(target, 'settings.json'), text)
      rmSync(join(f.dir, '.claude'), { recursive: true })
      symlinkSync(target, join(f.dir, '.claude'))
      await withEnv({ CLAUDE_CONFIG_DIR: into === 'claude-config' ? target : undefined }, () => {
        const found = staleHooks(f.dir, f.home)
        expect(found, into).toHaveLength(1)
        expect(found[0]?.removable).toBe(false)
        expect(found[0]?.note).toContain('never writes')
        expect(settingsWriteProblem(join(f.dir, '.claude', 'settings.json'), f.home)).toContain('never writes')
        const r = repairAgentFolder(envFor(f), f.dir, true, deps(f))
        expect(r.code, r.result.why).toBe(0)
        expect(readFileSync(join(target, 'settings.json'), 'utf8')).toBe(text)
        expect(readdirSync(target).filter((n) => n.includes('.bak-'))).toEqual([])
        expect(r.result.notes.join(' ')).toContain('never writes')
        // handed the hook anyway, the removal still refuses to write there
        expect(() =>
          removeStaleHooks(
            f.dir,
            found.map((h) => ({ ...h, removable: true })),
            f.home,
          ),
        ).toThrow('never writes')
      })
    }
  })

  it('a .claude that links somewhere harmless is written through, as a link on the file is', () => {
    const f = folder()
    const dot = tmp('stale-dotclaude-')
    const text = `${JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: staleGuard }] }] } }, null, 2)}\n`
    writeFileSync(join(dot, 'settings.json'), text)
    rmSync(join(f.dir, '.claude'), { recursive: true })
    symlinkSync(dot, join(f.dir, '.claude'))
    const r = repairAgentFolder(envFor(f), f.dir, true, deps(f))
    expect(r.code, r.result.why).toBe(0)
    expect(lstatSync(join(f.dir, '.claude')).isSymbolicLink()).toBe(true)
    expect(JSON.parse(readFileSync(join(dot, 'settings.json'), 'utf8')).hooks.PreToolUse).toBeUndefined()
  })
})

describe('R1-2: only the exact commands Talos wrote are removed', () => {
  const gone = '/home/alex/gone/talos-app/apps/bridge/src/cli.ts'
  const probes = [
    `[ -f ${gone} ] && echo yes || echo no`,
    `echo "restart: ${gone}"`,
    `mytool --config ${gone} --flag`,
    'f="$CLAUDE_PROJECT_DIR/hooks/mine.py"; [ -f "$f" ] || exit 0; python3 "$f"',
    `${staleGuard} # my edit`,
    `echo before; ${staleGuard}`,
  ]

  it("an owner's hook that mentions a gone Talos path, or opens like a kit hook for the owner's own script, or edits a guard hook, is not removable", () => {
    const d = tmp('stale-r12-')
    mkdirSync(join(d, 'hooks'))
    for (const c of probes) expect(hookProblem(c, d)?.removable ?? false, c).toBe(false)
  })

  it('the repair leaves every one of them in the file', () => {
    const f = folder()
    writeFileSync(
      join(f.dir, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: { PreToolUse: probes.map((c) => ({ matcher: 'Bash', hooks: [{ type: 'command', command: c }] })) },
      }),
    )
    rmSync(join(f.dir, '.claude', 'settings.local.json'))
    const r = repairAgentFolder(envFor(f), f.dir, true, deps(f))
    expect(r.code, r.result.why).toBe(0)
    const text = readFileSync(join(f.dir, '.claude', 'settings.json'), 'utf8')
    for (const c of probes) expect(text, c).toContain(JSON.stringify(c).slice(1, -1))
  })

  it('a kit hook is removable only when its whole command is one the kit template has written (its hash is on the list)', () => {
    const d = tmp('stale-kit-')
    mkdirSync(join(d, 'hooks'))
    expect(KIT_NOW.length).toBeGreaterThan(3)
    // every command of today's template is on the list (regenerate kit-hook-commands.ts when the template changes), and each is removable
    // when its script is gone
    for (const c of KIT_NOW) {
      expect(KIT_HOOK_COMMAND_HASHES, c).toContain(createHash('sha256').update(c).digest('hex'))
      expect(hookProblem(c, d)?.removable, c).toBe(true)
    }
    // the list holds the template's earlier versions too
    expect(KIT_HOOK_COMMAND_HASHES.length).toBeGreaterThanOrEqual(KIT_NOW.length)
    // one character different is not the kit's
    expect(hookProblem(`${KIT_CHAN} `, d)?.removable ?? false).toBe(false)
  })

  it('a guard hook is removable only when hookCommand would write it byte for byte', () => {
    const d = tmp('stale-guardform-')
    expect(hookProblem(staleGuard, d)?.removable).toBe(true)
    expect(hookProblem(staleGuard.replace('--no-env-file', '--no-env-file --inspect'), d)?.removable ?? false).toBe(
      false,
    )
  })
})

describe('R1-3: a refused guards re-pin is never ok', () => {
  const stub = (code: string) =>
    ((_a: unknown, _args: unknown, io: { out(l: string): void; err(l: string): void }) => {
      io.out(`guards refresh: refused ${code}`)
      io.err('a sentence')
      return 1
    }) as unknown as typeof runGuardsRefresh

  it('checkout-moved (the foreign-clone case): not ok, not verified, one plain line', () => {
    const f = folder()
    const r = repairAgentFolder(envFor(f), f.dir, true, { ...deps(f), guardsRefresh: stub('checkout-moved') })
    expect(r.code).toBe(1)
    expect(r.result.ok).toBe(false)
    expect(r.result.verified).toBe(false)
    expect(r.result.why).toContain('installed from another clone of Talos')
    expect(r.result.why).toContain('install-guards')
  })

  it('any other refusal says its word; not-installed is fine (there is no guard hook to be stale)', () => {
    const f = folder()
    const busy = repairAgentFolder(envFor(f), f.dir, true, { ...deps(f), guardsRefresh: stub('damaged') })
    expect(busy.code).toBe(1)
    expect(busy.result.why).toContain('(damaged)')
    const g = folder()
    const none = repairAgentFolder(envFor(g), g.dir, true, { ...deps(g), guardsRefresh: stub('not-installed') })
    expect(none.code, none.result.why).toBe(0)
    expect(none.result.ok).toBe(true)
  })
})

describe('R1-4: start refuses only while the app holds its lock', () => {
  const libc = process.platform === 'darwin' ? 'libc.dylib' : 'libc.so.6'
  /** Holds an exclusive flock on `path` as the app's supervisor does; returns the release. */
  function hold(path: string): () => void {
    writeFileSync(path, '')
    const fd = openSync(path, 'r+')
    const lib = dlopen(libc, { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } })
    expect(lib.symbols.flock(fd, 2 | 4)).toBe(0)
    return () => {
      lib.symbols.flock(fd, 8)
      closeSync(fd)
    }
  }
  const setup = (f: Folder) => {
    const d = join(f.userHome, 'Library', 'Application Support', 'Talos')
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'desktop.json'), JSON.stringify({ v: 1, agent_dir: f.dir }))
    return join(d, 'desktop.json.agent.lock')
  }
  const says = (r: { err: string }) => r.err.includes('The Talos app is running the agent')

  it('desktop.json names the folder but the app is not running (no lock file, or a lock nobody holds): start goes on', async () => {
    const f = folder()
    const lock = setup(f)
    expect(says(await cli(['start', '--agent-dir', f.dir, '--dry-run'], f))).toBe(false)
    writeFileSync(lock, '')
    expect(says(await cli(['start', '--agent-dir', f.dir, '--dry-run'], f))).toBe(false)
  })

  it('while the app holds its lock start refuses with the plain line; --even-with-app and TALOS_EVEN_WITH_APP start anyway', async () => {
    const f = folder()
    const release = hold(setup(f))
    try {
      const r = await cli(['start', '--agent-dir', f.dir, '--dry-run'], f)
      expect(r.code).toBe(1)
      expect(r.err).toContain(`The Talos app is running the agent in ${f.dir}. Stop it from the app's menu first`)
      expect(r.err).toContain('--even-with-app')
      expect(says(await cli(['start', '--agent-dir', f.dir, '--dry-run', '--even-with-app'], f))).toBe(false)
      await withEnv({ TALOS_EVEN_WITH_APP: '1' }, async () => {
        expect(says(await cli(['start', '--agent-dir', f.dir, '--dry-run'], f))).toBe(false)
      })
    } finally {
      release()
    }
    // released: free again
    expect(says(await cli(['start', '--agent-dir', f.dir, '--dry-run'], f))).toBe(false)
  })

  it('another folder, a ~ path and a broken desktop.json', async () => {
    const f = folder()
    const rel = join(f.userHome, 'agent')
    mkdirSync(rel)
    const lock = setup(f)
    const release = hold(lock)
    try {
      expect(says(await cli(['start', '--agent-dir', rel, '--dry-run'], f))).toBe(false)
      const dj = join(f.userHome, 'Library', 'Application Support', 'Talos', 'desktop.json')
      writeFileSync(dj, JSON.stringify({ agent_dir: '~/agent' }))
      expect(says(await cli(['start', '--agent-dir', rel, '--dry-run'], f))).toBe(true)
      writeFileSync(dj, '{ broken')
      expect(says(await cli(['start', '--agent-dir', rel, '--dry-run'], f))).toBe(false)
    } finally {
      release()
    }
  })
})

describe('R1-5: the repair keeps a copy of .mcp.json', () => {
  it('--yes keeps the old .mcp.json beside it, byte for byte', () => {
    const f = folder()
    writeFileSync(
      join(f.dir, '.mcp.json'),
      JSON.stringify({ mcpServers: { 'talos-app': { command: '/home/alex/gone/bin/bun', args: ['x'] } } }),
    )
    const old = readFileSync(join(f.dir, '.mcp.json'), 'utf8')
    const r = repairAgentFolder(envFor(f), f.dir, true, deps(f))
    expect(r.code, r.result.why).toBe(0)
    const bak = readdirSync(f.dir).find((n) => n.startsWith('.mcp.json.bak-')) as string
    expect(readFileSync(join(f.dir, bak), 'utf8')).toBe(old)
  })
})

describe('R1-7 and R1-8, python, and what is printed', () => {
  it('an unparseable pid file is never deleted, even when it names a live process; a readable dead one is', () => {
    const dir = tmp('stale-pids-')
    writeFileSync(join(dir, 'bot.pid'), `{"pid":"${process.pid}"}`)
    writeFileSync(join(dir, 'bridge.pid'), 'garbage')
    expect(stalePidFiles([dir], () => false)).toEqual([])
    writeFileSync(join(dir, 'bot.pid'), `${DEAD}\n`)
    expect(stalePidFiles([dir], () => false).map((p) => p.path.split('/').pop())).toEqual(['bot.pid'])
  })

  it('a launcher whose old clone is a parent of this clone is rewritten once, on whole paths', () => {
    const f = folder()
    const old = dirname(REPO)
    const launch = join(f.dir, 'start-talos.sh')
    writeFileSync(
      launch,
      `#!/usr/bin/env bash\n# Written by the Talos install.sh. Re-run ./install.sh to refresh it; delete it any time.\n# talos-clone: ${old}\nexec bun --no-env-file run ${old}/apps/bridge/src/cli.ts start --agent-dir ${f.dir} -- --plugin-dir ${old}/plugins/talos-app-mod --model opus "$@"\n`,
    )
    const r = repairAgentFolder(envFor(f), f.dir, true, deps(f))
    expect(r.code, r.result.why).toBe(0)
    const text = readFileSync(launch, 'utf8')
    expect(text).toContain(`# talos-clone: ${REPO}\n`)
    expect(text).toContain(
      `exec bun --no-env-file run ${REPO}/apps/bridge/src/cli.ts start --agent-dir ${f.dir} -- --plugin-dir ${REPO}/plugins/talos-app-mod --model opus "$@"`,
    )
  })

  it('python3 that cannot start is a plain note, not a crash', async () => {
    const f = folder()
    await withEnv({ PATH: tmp('stale-nopath-') }, () => {
      const r = repairAgentFolder(envFor(f), f.dir, false, deps(f))
      expect(r.result.notes.join(' ')).toContain('python3 could not be started')
    })
  })

  it('only a real kit-hook change is announced as added kit hooks: a repair that only removes a stale hook does not say it added any', () => {
    const f = folder()
    const r = repairAgentFolder(envFor(f), f.dir, true, deps(f))
    expect(r.result.changed.join('|')).toContain('removed 2 hooks')
    const g = folder()
    // the kit hooks are all registered already: nothing to add
    writeFileSync(join(g.dir, '.claude', 'settings.json'), JSON.stringify({ hooks: {} }))
    rmSync(join(g.dir, '.claude', 'settings.local.json'))
    rmSync(join(g.dir, 'hooks', 'session-start.py'))
    const q = repairAgentFolder(envFor(g), g.dir, true, deps(g))
    expect(q.result.changed.join('|')).not.toContain("added the kit's hooks")
  })
  it('an unknown hook is printed without its text, in the JSON, the plain output and adopt', async () => {
    const f = folder()
    const c = 'API_TOKEN=sekrit123 /gone/.bun/bin/bun /gone/x.ts'
    writeFileSync(
      join(f.dir, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: c }] }] } }),
    )
    rmSync(join(f.dir, '.claude', 'settings.local.json'))
    const dry = repairAgentFolder(envFor(f), f.dir, false, deps(f))
    expect(JSON.stringify(dry.result)).not.toContain('sekrit123')
    expect(dry.result.stale_hooks[0]?.command).toBe('a command (hidden)')
    const a = await cli(['adopt', '--agent-dir', f.dir, '--dry-run'], f)
    expect(a.out).toContain('a command (hidden)')
    expect(a.out + a.err).not.toContain('sekrit123')
    const p = await cli(['repair-agent-folder', f.dir], f)
    expect(p.out + p.err).not.toContain('sekrit123')
  })
})

// G2: the kit's hook commands now pick TALOS_PYTHON (and the statusLine runs no git). A kit hook whose script is gone is still the kit's
// own and removable in every form the kit ever shipped, and a command that merely looks like one is not.
describe('the kit hook forms, old and new', () => {
  const template = JSON.parse(readFileSync(join(REPO, 'kit', 'templates', 'dot-claude', 'settings.json'), 'utf8')) as {
    hooks: Record<string, { hooks: { command?: string }[] }[]>
    statusLine: { command: string }
  }
  const shipped = [
    ...Object.values(template.hooks).flatMap((gs) => gs.flatMap((g) => g.hooks.map((h) => h.command ?? ''))),
    template.statusLine.command,
  ].filter((c) => c.includes('hooks/'))
  const OLD_STATUSLINE =
    'd="${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"; f="$d/hooks/statusline.py"; [ -f "$f" ] || exit 0; command -v python3 >/dev/null 2>&1 || exit 0; python3 "$f"'

  it('every command the template ships is a kit hook: gone script removable, present script left alone', () => {
    expect(shipped.length).toBeGreaterThan(20)
    for (const c of shipped) {
      const d = tmp('kitform-')
      mkdirSync(join(d, 'hooks'))
      const name = /hooks\/([A-Za-z0-9_.-]+\.(?:py|sh))/.exec(c)?.[1] as string
      expect(hookProblem(c, d)?.removable, `gone: ${name}`).toBe(true)
      writeFileSync(join(d, 'hooks', name), '')
      expect(hookProblem(c, d), `present: ${name}`).toBeUndefined()
    }
  })
  it('the statusLine of earlier kits (with its git fallback) is still recognised', () => {
    const d = tmp('kitform-')
    expect(hookProblem(OLD_STATUSLINE, d)?.removable).toBe(true)
  })
  it("the new statusLine form is the kit's and runs no git", () => {
    expect(template.statusLine.command).not.toContain('git ')
    expect(template.statusLine.command).toContain('TALOS_PYTHON')
  })
  it("an owner's hook that only mentions a hook path is not taken for the kit's", () => {
    const d = tmp('kitform-')
    expect(hookProblem('my-wrapper f="$CLAUDE_PROJECT_DIR/hooks/gone.py"', d)).toBeUndefined()
  })
})

describe('R2-1: every form hookCommand has written', () => {
  const deny = `printf '%s\\n' '${GUARD_HOOK_GONE_JSON}'`
  const cache = 'BUN_RUNTIME_TRANSPILER_CACHE_PATH=0'
  /** Each form as its commit wrote it (b549c9851, 6e013ee61, 8955b282e, 9578781fb, 9aaf8a68f, 5c7a36bc3), over the quoted paths. */
  const forms = (bun: string, checkout: string, rules: string, sha: string) => {
    const b = JSON.stringify(bun)
    const cli = JSON.stringify(join(checkout, 'apps', 'bridge', 'src', 'cli.ts'))
    const conf = JSON.stringify(join(checkout, 'apps', 'bridge', 'bunfig.toml'))
    const r = JSON.stringify(rules)
    return [
      `${b} ${cli} guard-hook --config ${r} --sha ${sha}`,
      `[ -x ${b} ] && [ -f ${cli} ] && exec ${b} ${cli} guard-hook --config ${r} --sha ${sha} || ${deny}`,
      `[ -f ${b} ] && [ -x ${b} ] && [ -f ${cli} ] && exec ${b} ${cli} guard-hook --config ${r} --sha ${sha} || ${deny}`,
      `[ -f ${b} ] && [ -x ${b} ] && [ -f ${cli} ] && ${cache} exec ${b} ${cli} guard-hook --config ${r} --sha ${sha} || ${deny}`,
      `[ -f ${b} ] && [ -x ${b} ] && [ -f ${cli} ] && [ -f ${conf} ] && ${cache} exec ${b} --no-env-file --config=${conf} ${cli} guard-hook --config ${r} --sha ${sha} || ${deny}`,
      `[ -f ${b} ] && [ -x ${b} ] && [ -f ${cli} ] && [ -f ${conf} ] && unset BUN_OPTIONS && ${cache} exec ${b} --no-env-file --config=${conf} ${cli} guard-hook --config ${r} --sha ${sha} || ${deny}`,
    ]
  }

  it('every older form with a gone bun or clone is removable; the same forms with everything there are not stale', () => {
    const d = tmp('stale-forms-')
    const live = tmp('stale-live-')
    mkdirSync(join(live, 'apps', 'bridge', 'src'), { recursive: true })
    writeFileSync(join(live, 'apps', 'bridge', 'src', 'cli.ts'), '// x\n')
    writeFileSync(join(live, 'apps', 'bridge', 'bunfig.toml'), '')
    for (const [i, c] of forms('/home/alex/gone/bin/bun', OLD_CLONE, '/home/alex/rules.json', 'abc123').entries()) {
      expect(hookProblem(c, d)?.removable, `form ${i} with a gone bun and clone`).toBe(true)
      expect(guardHookInfo(c), `form ${i} is read`).toBeDefined()
    }
    for (const [i, c] of forms(process.execPath, live, '/home/alex/rules.json', 'abc123').entries())
      expect(hookProblem(c, d), `form ${i} with everything there`).toBeUndefined()
    // the newest form is what hookCommand writes today (a drift in hookCommand fails here: add its new form to GUARD_FORMS)
    expect(
      forms('/home/alex/gone/bin/bun', OLD_CLONE, '/home/alex/.config/talos/app/guards/guards.json', 'abc123').at(-1),
    ).toBe(staleGuard)
  })

  it('an older form is removed by the repair, and a form that is one character off is not', () => {
    const f = folder()
    const old = forms('/home/alex/gone/bin/bun', OLD_CLONE, '/home/alex/rules.json', 'abc123')[3] as string
    const edited = `${old} # mine`
    writeFileSync(
      join(f.dir, '.claude', 'settings.local.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: 'Bash', hooks: [{ type: 'command', command: old }] },
            { matcher: 'Bash', hooks: [{ type: 'command', command: edited }] },
          ],
        },
      }),
    )
    const r = repairAgentFolder(envFor(f), f.dir, true, deps(f))
    expect(r.code, r.result.why).toBe(0)
    const left = JSON.parse(readFileSync(join(f.dir, '.claude', 'settings.local.json'), 'utf8')).hooks.PreToolUse as {
      hooks: { command: string }[]
    }[]
    expect(left.flatMap((g) => g.hooks.map((h) => h.command))).toEqual([edited])
  })
})

describe('R2-2 and R2-3: a link that flips, and a backup that follows a link', () => {
  describe('R5: the reason does not depend on which name the computer reports (macOS lsof gives the first name it finds)', () => {
    it('a hard-linked file is refused as having more than one name, whatever path is reported for it', () => {
      const d = tmp('stale-nlink-fake-')
      const home = tmp('stale-nlink-fake-home-')
      writeFileSync(join(d, 'settings.json'), '{}\n')
      linkSync(join(d, 'settings.json'), join(d, 'other-name.json'))
      for (const reported of [join(d, 'other-name.json'), join(home, 'prot.json')]) {
        fdPathSeams.fake = () => reported
        try {
          for (const write of [false, true]) {
            const c = openChecked(join(d, 'settings.json'), mcpProtectedRoots(home), write)
            expect((c as { problem: string }).problem).toContain('more than one name')
          }
        } finally {
          fdPathSeams.fake = undefined
        }
      }
    })

    it('a path reported for the same file under another name is refused as having another name on disk, not as changed', () => {
      const d = tmp('stale-name-fake-')
      const home = tmp('stale-name-fake-home-')
      const real = join(d, 'settings.json')
      writeFileSync(real, '{}\n')
      const alias = join(d, 'alias.json')
      symlinkSync(real, alias)
      fdPathSeams.fake = () => alias
      try {
        const c = openChecked(real, mcpProtectedRoots(home), false)
        expect((c as { problem: string }).problem).toContain('another name on disk')
        expect((c as { problem: string }).problem).not.toContain('changed while')
      } finally {
        fdPathSeams.fake = undefined
      }
      fdPathSeams.fake = () => join(d, 'nothing-here.json')
      try {
        const c = openChecked(real, mcpProtectedRoots(home), false)
        expect((c as { problem: string }).problem).toContain('changed while it was being checked')
      } finally {
        fdPathSeams.fake = undefined
      }
    })
  })

  describe('R5-5: tests that go red when the check they name is removed', () => {
    const mcpEntryNow = () => mcpEntry(join(REPO, 'apps', 'bridge'), '/home/alex/.config/talos/app')

    it('R4-3: a folder above .mcp.json swapped for a link to another folder is refused when the file is read (the read is by the checked descriptor)', () => {
      const base = tmp('stale-mcpdir-')
      const home = tmp('stale-mcpdir-home-')
      const agent = join(base, 'agent')
      const alt = join(base, 'alt')
      mkdirSync(agent)
      mkdirSync(alt)
      writeFileSync(join(agent, '.mcp.json'), '{"mcpServers":{}}\n')
      const altText = '{"mcpServers":{"other":{"command":"x"}},"secretKey":"sk-live-alt"}\n'
      writeFileSync(join(alt, '.mcp.json'), altText)
      safeSeams.afterResolve = () => {
        safeSeams.afterResolve = undefined
        renameSync(agent, `${agent}.away`)
        symlinkSync(alt, agent)
      }
      try {
        expect(() => installMcp(agent, mcpEntryNow(), false, mcpProtectedRoots(home))).toThrow()
      } finally {
        safeSeams.afterResolve = undefined
      }
      expect(readFileSync(join(alt, '.mcp.json'), 'utf8')).toBe(altText)
    })

    it('a path reported for the open file that is not the checked path (and not the same file) is refused as changed', () => {
      const d = tmp('stale-same-')
      const home = tmp('stale-same-home-')
      writeFileSync(join(d, 'settings.json'), '{}\n')
      writeFileSync(join(d, 'unrelated.json'), '{"x":1}\n')
      fdPathSeams.fake = () => join(d, 'unrelated.json')
      try {
        const c = openChecked(join(d, 'settings.json'), mcpProtectedRoots(home), false)
        expect(isProblem(c)).toBe(true)
        expect((c as { problem: string }).problem).toContain('changed while it was being checked')
      } finally {
        fdPathSeams.fake = undefined
      }
    })

    it('a .mcp.json another program saved between the read and the write is not overwritten (the read state is handed to the write)', () => {
      const f = folder()
      const file = join(f.dir, '.mcp.json')
      writeFileSync(file, '{"mcpServers":{}}\n')
      const theirs = '{"mcpServers":{"theirs":{"command":"y"}},"added":"by another program"}\n'
      safeSeams.beforeDirOpen = () => {
        safeSeams.beforeDirOpen = undefined
        writeFileSync(file, theirs)
      }
      try {
        expect(() => installMcp(f.dir, mcpEntryNow(), false, mcpProtectedRoots(f.home))).toThrow(
          'changed by another program',
        )
      } finally {
        safeSeams.beforeDirOpen = undefined
      }
      expect(readFileSync(file, 'utf8')).toBe(theirs)
    })

    it('lsof runs in the C locale whatever the caller has set, so its escapes are the ones that are decoded', () => {
      const was = { all: process.env.LC_ALL, lang: process.env.LANG }
      process.env.LC_ALL = 'en_US.UTF-8'
      process.env.LANG = 'en_US.UTF-8'
      try {
        expect(lsofEnv().LC_ALL).toBe('C')
      } finally {
        if (was.all === undefined) delete process.env.LC_ALL
        else process.env.LC_ALL = was.all
        if (was.lang === undefined) delete process.env.LANG
        else process.env.LANG = was.lang
      }
    })
  })

  /** A background loop that flips `link` between two targets as fast as it can; returns the stop. */
  function flip(link: string, a: string, b: string): () => void {
    const proc = Bun.spawn(['bash', '-c', `while :; do ln -sfn "${a}" "${link}"; ln -sfn "${b}" "${link}"; done`], {
      stdout: 'ignore',
      stderr: 'ignore',
    })
    return () => proc.kill()
  }

  it(
    'a settings file whose link flips between a harmless file and one in the Talos home is never written in the Talos home',
    () => {
      const f = folder()
      const dot = tmp('stale-flip-')
      const safe = join(dot, 'safe.json')
      const protectedFile = join(f.home, 'protected.json')
      const protectedText = `${JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: staleGuard }] }] } }, null, 2)}\n`
      writeFileSync(protectedFile, protectedText)
      const link = join(f.dir, '.claude', 'settings.local.json')
      rmSync(link)
      symlinkSync(safe, link)
      const stop = flip(link, safe, protectedFile)
      try {
        for (let i = 0; i < 40; i++) {
          writeFileSync(safe, protectedText)
          try {
            repairAgentFolder(envFor(f), f.dir, true, deps(f))
          } catch {
            // a refusal is fine
          }
          expect(readFileSync(protectedFile, 'utf8'), `attempt ${i}`).toBe(protectedText)
        }
      } finally {
        stop()
      }
      expect(readdirSync(f.home).filter((n) => n.includes('.bak-') || n.includes('.tmp'))).toEqual([])
    },
    t(120_000),
  )

  it(
    '.claude flipping between a harmless folder and the Talos home: the kit merge writes nothing there',
    () => {
      const f = folder()
      const dot = tmp('stale-flipdir-')
      const protectedDir = join(f.home, 'claude-like')
      mkdirSync(protectedDir)
      const text = `${JSON.stringify({ permissions: {} })}\n`
      writeFileSync(join(protectedDir, 'settings.json'), text)
      writeFileSync(join(dot, 'settings.json'), text)
      rmSync(join(f.dir, '.claude'), { recursive: true })
      symlinkSync(dot, join(f.dir, '.claude'))
      const stop = flip(join(f.dir, '.claude'), dot, protectedDir)
      try {
        for (let i = 0; i < 40; i++) {
          try {
            repairAgentFolder(envFor(f), f.dir, true, deps(f))
          } catch {
            // a refusal is fine
          }
          expect(readFileSync(join(protectedDir, 'settings.json'), 'utf8'), `attempt ${i}`).toBe(text)
          writeFileSync(join(dot, 'settings.json'), text)
        }
      } finally {
        stop()
      }
      expect(readdirSync(protectedDir).sort()).toEqual(['settings.json'])
    },
    t(120_000),
  )

  it('a backup is never made from a link that leads into the Talos home: the secret does not land in the agent folder', () => {
    const f = folder()
    const secret = join(f.home, 'secrets')
    writeFileSync(secret, 'sk' + '-live-0123456789secret\n')
    const mcp = join(f.dir, '.mcp.json')
    symlinkSync(secret, mcp)
    expect(() => backupFileChecked(mcp, mcpProtectedRoots(f.home))).toThrow('not a .json file')
    rmSync(mcp)
    writeFileSync(join(f.home, 'secrets.json'), 'sk' + '-live-0123456789secret\n')
    symlinkSync(join(f.home, 'secrets.json'), mcp)
    expect(() => backupFileChecked(mcp, mcpProtectedRoots(f.home))).toThrow('never writes')
    expect(readdirSync(f.dir).filter((n) => n.startsWith('.mcp.json.bak-'))).toEqual([])
    // and through the repair as a whole: refused, nothing copied
    const r = repairAgentFolder(envFor(f), f.dir, true, deps(f))
    expect(r.code).toBe(1)
    for (const n of readdirSync(f.dir))
      if (n.includes('.bak-')) expect(readFileSync(join(f.dir, n), 'utf8')).not.toContain('sk-live')
    // a harmless link is copied from the descriptor
    const ok = tmp('stale-bak-')
    writeFileSync(join(ok, 'mcp.json'), '{"mcpServers":{}}\n')
    rmSync(mcp)
    symlinkSync(join(ok, 'mcp.json'), mcp)
    backupFileChecked(mcp, mcpProtectedRoots(f.home))
    const bak = readdirSync(ok).find((n) => n.startsWith('mcp.json.bak-')) as string
    expect(readFileSync(join(ok, bak), 'utf8')).toBe('{"mcpServers":{}}\n')
  })
})

describe('R2-5 and R4-5: what is printed', () => {
  it('a command Talos wrote exactly is shown in full, even when a path in it looks like a secret', () => {
    expect(redactCommand(KIT_CHAN)).toBe(KIT_CHAN)
    expect(redactCommand(staleGuard)).toBe(staleGuard)
    const odd = hookCommand('/home/alex/gone/bin/bun', OLD_CLONE, '/home/alex/sk-abcdefgh12/rules.json', 'abc123')
    expect(redactCommand(odd)).toBe(odd)
  })

  it('the match is exact over the WHOLE command: a known command with more after it is an unknown command, and prints only its program', () => {
    for (const known of [KIT_CHAN, staleGuard]) {
      for (const extra of ['; curl x', ' # sk-abcdefgh12', ' && curl https://u:pw@h', '\ncurl evil']) {
        const out = redactCommand(`${known}${extra}`)
        expect(out.endsWith('(arguments hidden)') || out === 'a command (hidden)', `${extra}`).toBe(true)
        expect(out).not.toContain('curl')
        expect(out).not.toContain('sk-abcdefgh12')
        expect(out).not.toContain('pw@h')
      }
    }
    // not normalised either: a changed space is not the kit's command
    expect(redactCommand(`${KIT_CHAN} `)).not.toBe(KIT_CHAN)
    expect(redactCommand(` ${staleGuard}`)).not.toBe(staleGuard)
  })

  it('an unknown command prints its program name and (arguments hidden): no argument text, whatever it is', () => {
    const table: [string, string][] = [
      ['curl -H "X-Api-Key: abc123secret" https://x', 'curl'],
      ['curl -u alice:pw1234 https://x', 'curl'],
      ['curl https://user:pw5678@host/path', 'curl'],
      ['mysql -h db -ppw9999 mydb', 'mysql'],
      ['redis-cli -a hunter3 ping', 'redis-cli'],
      ['echo ghp_abcdefghij1234567890 xox' + 'b-1234567890-abcdef AKI' + 'AABCDEFGHIJKLMNOP', 'echo'],
    ]
    for (const [command, program] of table) {
      const out = redactCommand(command)
      expect(out, command).toBe(`${program} (arguments hidden)`)
      for (const word of command.split(/\s+/).slice(1)) if (word.length > 3 && !out.includes(word)) continue
      for (const secret of [
        'abc123secret',
        'pw1234',
        'pw5678',
        'pw9999',
        'hunter3',
        'ghp_abcdefghij',
        'pw7777',
        'sk-abcdef123456',
        'qux',
      ])
        expect(out, `${command} leaks ${secret}`).not.toContain(secret)
    }
    expect(redactCommand('')).toBe('a command (hidden)')
    expect(redactCommand('A=1 B=2')).toBe('a command (hidden)')
  })

  it('a first word that is not a plain path hides the command: no quote parsing to leak through', () => {
    for (const [command, secret] of [
      ['PASSWORD="pa\\"ssw0rd-tail" /gone/bin/mysql', 'ssw0rd'],
      ['PASSWORD="pa\\"ssw0rd-tail" /gone/bin/mysql', 'tail'],
      ['TOKEN="abc"SECRETPART /gone/cmd', 'SECRETPART'],
      ['TOKEN="abc"SECRETPART /gone/cmd', 'abc'],
      ["'/gone/bin/my tool' --token sk-abcdef123456", 'sk-abcdef'],
      ['DATABASE_URL=postgres://u:pw7777@h/db psql', 'pw7777'],
      ['PGPASSWORD=$(cat ~/.pw) psql -h x', 'pw'],
      ['FOO=bar BAZ=qux run', 'qux'],
      ['/gone/sk-abcdefgh12/bin/tool --x', 'sk-abcdefgh12'],
    ] as [string, string][]) {
      const out = redactCommand(command)
      expect(out.includes(secret), `${command} -> ${out}`).toBe(false)
      expect(out === 'a command (hidden)' || out === 'tool (arguments hidden)', `${command} -> ${out}`).toBe(true)
    }
  })

  it('the note about a hook whose program is gone names the program only, never its folders', async () => {
    const f = folder()
    writeFileSync(
      join(f.dir, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: { Stop: [{ hooks: [{ type: 'command', command: '/gone/sk-abcdefgh12/bin/tool --x' }] }] },
      }),
    )
    rmSync(join(f.dir, '.claude', 'settings.local.json'))
    const r = repairAgentFolder(envFor(f), f.dir, false, deps(f))
    const note = r.result.stale_hooks[0]?.note ?? ''
    expect(note).toContain('it runs tool, which is gone')
    expect(note).not.toContain('sk-abcdefgh12')
    expect(note).not.toContain('/gone')
  })

  it('there is no pattern to run away on: a hostile one-megabyte command is read in one pass', () => {
    const t0 = Date.now()
    for (const c of [
      'A="'.repeat(300_000),
      `${'a='.repeat(400_000)}x`,
      `${'"'.repeat(1_000_000)}`,
      `X=${'\\'.repeat(500_000)} y`,
    ])
      expect(redactCommand(c).length).toBeLessThan(200)
    expect(Date.now() - t0).toBeLessThan(t(5000))
  })
})

describe('the guard hook of a gone clone is re-installed with the owner’s yes', () => {
  const guardsDir = (f: Folder) => join(f.home, 'guards')
  const writeGuards = (f: Folder, command: string) => {
    mkdirSync(guardsDir(f), { recursive: true })
    writeFileSync(
      join(guardsDir(f), 'settings.json'),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }] } }),
    )
  }
  const installer = (calls: unknown[], rc = 0) =>
    ((a: unknown, _args: unknown, io: { out(l: string): void; err(l: string): void }) => {
      calls.push(a)
      if (rc) io.err('Guards not installed: no.')
      return rc
    }) as unknown as typeof runInstallGuards
  const refuse = (code: string) =>
    ((_a: unknown, _args: unknown, io: { out(l: string): void; err(l: string): void }) => {
      io.out(`guards refresh: refused ${code}`)
      return 1
    }) as unknown as typeof runGuardsRefresh

  it('a guard hook whose clone is gone: the plan says it would be re-installed; --yes does it, from this clone, and the repair is ok', () => {
    const f = folder()
    writeGuards(f, staleGuard)
    const calls: { checkout?: string; home?: string }[] = []
    const dry = repairAgentFolder(envFor(f), f.dir, false, { ...deps(f), installGuards: installer(calls) })
    expect(dry.result.would_change.join('|')).toContain('re-installed the guard hook from this Talos')
    expect(dry.result.would_change.join('|')).toContain(OLD_CLONE)
    expect(calls).toHaveLength(0)
    const r = repairAgentFolder(envFor(f), f.dir, true, {
      ...deps(f),
      installGuards: installer(calls),
      guardsRefresh: (() => 0) as unknown as typeof runGuardsRefresh,
    })
    expect(r.code, r.result.why).toBe(0)
    expect(r.result.ok).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.checkout).toBe(REPO)
    expect(calls[0]?.home).toBe(f.home)
    expect(r.result.changed.join('|')).toContain('re-installed the guard hook')
  })

  it('a re-install that fails is said plainly (exit 1)', () => {
    const f = folder()
    writeGuards(f, staleGuard)
    const r = repairAgentFolder(envFor(f), f.dir, true, { ...deps(f), installGuards: installer([], 1) })
    expect(r.code).toBe(1)
    expect(r.result.why).toContain('could not be re-installed')
  })

  it('another clone’s guard hook that still works is left alone: a note, not a failure', () => {
    const f = folder()
    const other = tmp('stale-otherguard-')
    mkdirSync(join(other, 'apps', 'bridge', 'src'), { recursive: true })
    writeFileSync(join(other, 'apps', 'bridge', 'src', 'cli.ts'), '// x\n')
    writeFileSync(join(other, 'apps', 'bridge', 'bunfig.toml'), '')
    writeGuards(f, hookCommand(process.execPath, other, '/home/alex/rules.json', 'abc123'))
    const calls: unknown[] = []
    const r = repairAgentFolder(envFor(f), f.dir, true, {
      ...deps(f),
      installGuards: installer(calls),
      guardsRefresh: refuse('checkout-moved'),
    })
    expect(r.code, r.result.why).toBe(0)
    expect(calls).toHaveLength(0)
    expect(r.result.notes.join(' ')).toContain('still works')
  })
})

describe('R3-1: where the open descriptor really is', () => {
  /** A folder `dir` with a settings.json, a protected folder with its own, and the roots for that Talos home. */
  function world() {
    const d = tmp('stale-fswap-')
    const home = tmp('stale-fswap-home-')
    const dir = join(d, 'dotclaude')
    mkdirSync(dir)
    writeFileSync(join(dir, 'settings.json'), '{"safe":true}\n')
    const prot = join(home, 'guards')
    mkdirSync(prot)
    writeFileSync(join(prot, 'settings.json'), '{"protected":true}\n')
    /** Swaps the folder for a link to the protected one: the file's name still resolves, to another place. */
    const swap = () => {
      renameSync(dir, `${dir}.away`)
      symlinkSync(prot, dir)
    }
    return { dir, prot, roots: mcpProtectedRoots(home), swap, file: join(dir, 'settings.json') }
  }
  const untouched = (w: ReturnType<typeof world>) => {
    expect(readFileSync(join(w.prot, 'settings.json'), 'utf8')).toBe('{"protected":true}\n')
    expect(readdirSync(w.prot)).toEqual(['settings.json'])
  }

  it('a FOLDER above the file swapped for a link to the Talos home between the resolve and the open is refused: the descriptor is somewhere else', () => {
    const w = world()
    const c = openChecked(w.file, w.roots, true, { afterResolve: w.swap })
    expect(isProblem(c)).toBe(true)
    // macOS refuses the link in the open itself (O_NOFOLLOW_ANY); elsewhere the descriptor is found to be in the Talos home
    expect((c as { problem: string }).problem).toMatch(
      process.platform === 'darwin'
        ? /could not be opened as the file that was checked/
        : /inside .*never writes|changed while it was being checked/,
    )
    untouched(w)
  })

  it('a folder swapped after it was verified, before a file is made in it: the new file is found to be elsewhere, removed, and nothing is written or copied there', () => {
    for (const what of ['write', 'backup']) {
      const w = world()
      const c = openChecked(w.file, w.roots, true)
      expect(isProblem(c) || c === undefined).toBe(false)
      if (!c || isProblem(c)) return
      safeSeams.afterDirVerified = w.swap
      try {
        expect(() => (what === 'write' ? writeThrough(c, '{"new":1}\n') : backupChecked(w.file, c)), what).toThrow()
      } finally {
        safeSeams.afterDirVerified = undefined
        closeChecked(c)
      }
      untouched(w)
    }
  })

  it('a file that is not swapped is written through a temp file renamed over (whole or not at all), with a copy of the old content beside it', () => {
    const w = world()
    const c = openChecked(w.file, w.roots, true)
    if (!c || isProblem(c)) throw new Error('expected an open file')
    backupChecked(w.file, c)
    writeThrough(c, '{"new":1}\n')
    closeChecked(c)
    expect(readFileSync(w.file, 'utf8')).toBe('{"new":1}\n')
    const names = readdirSync(w.dir)
    expect(names.filter((n) => n.includes('.tmp-'))).toEqual([])
    const bak = names.find((n) => n.startsWith('settings.json.bak-')) as string
    expect(readFileSync(join(w.dir, bak), 'utf8')).toBe('{"safe":true}\n')
  })

  // skip: the macOS routes (lsof for the path, libc renameat for the rename) are tried where lsof is (/usr/sbin first, as on a Mac)
  it.skipIf(!lsofPath())(
    'the macOS routes (lsof, renameat) read the same place and write the same file as the Linux ones',
    () => {
      const w = world()
      fdPathSeams.forceLsof = true
      fdPathSeams.forceRenameat = true
      try {
        const c = openChecked(w.file, w.roots, true)
        if (!c || isProblem(c)) throw new Error(`expected an open file: ${JSON.stringify(c)}`)
        backupChecked(w.file, c)
        writeThrough(c, '{"new":2}\n')
        closeChecked(c)
        expect(readFileSync(w.file, 'utf8')).toBe('{"new":2}\n')
        // and the folder swap is still found by the lsof route
        const w2 = world()
        const bad = openChecked(w2.file, w2.roots, true, { afterResolve: w2.swap })
        expect(isProblem(bad)).toBe(true)
        untouched(w2)
      } finally {
        fdPathSeams.forceLsof = false
        fdPathSeams.forceRenameat = false
      }
    },
  )

  it('lsof output is read: the n line, spaces and all', () => {
    expect(fdPathFromLsof('p123\nf5\nn/tmp/a b/settings.json\n')?.toString()).toBe('/tmp/a b/settings.json')
    expect(fdPathFromLsof('p123\nf5\n')).toBeUndefined()
  })
})

describe('R2-2: the file that was checked is the file that is written', () => {
  it('a file with more than one name is never written (a hard link would write the other name too)', () => {
    const d = tmp('stale-nlink-')
    const home = tmp('stale-nlink-home-')
    writeFileSync(join(d, 'settings.json'), '{}\n')
    linkSync(join(d, 'settings.json'), join(d, 'other-name.json'))
    const c = openChecked(join(d, 'settings.json'), mcpProtectedRoots(home), true)
    expect(isProblem(c)).toBe(true)
    expect((c as { problem: string }).problem).toContain('more than one name')
  })
})

/** A background loop that flips `link` between two targets as fast as it can; returns the stop. */
function flipLink(link: string, a: string, b: string): () => void {
  const proc = Bun.spawn(['bash', '-c', `while :; do ln -sfn "${a}" "${link}"; ln -sfn "${b}" "${link}"; done`], {
    stdout: 'ignore',
    stderr: 'ignore',
  })
  return () => proc.kill()
}

describe('R4-2: names the way lsof prints them', () => {
  const names = ['Büro agent', 'Büro nfd', 'back\\slash', 'tab\tname', 'new\nline', 'caret^name', 'dollar$x']
  const open = (name: string) => {
    const d = tmp('stale-name-')
    const dir = join(d, name)
    mkdirSync(dir)
    const file = join(dir, 'settings.json')
    writeFileSync(file, '{"a":1}\n')
    return { file, dir, home: tmp('stale-name-home-') }
  }

  it.each(names)('%j is opened, found to be where it was checked, and written, by both routes', (name) => {
    for (const forced of [false, true]) {
      if (forced && !lsofPath()) continue // skip: the lsof route needs lsof
      fdPathSeams.forceLsof = forced
      fdPathSeams.forceRenameat = forced
      try {
        const w = open(`${name}-${forced}`)
        const c = openChecked(w.file, mcpProtectedRoots(w.home), true)
        expect(isProblem(c), `${JSON.stringify(c)} (lsof route ${forced})`).toBe(false)
        if (!c || isProblem(c)) return
        backupChecked(w.file, c)
        writeThrough(c, '{"b":2}\n')
        closeChecked(c)
        expect(readFileSync(w.file, 'utf8')).toBe('{"b":2}\n')
      } finally {
        fdPathSeams.forceLsof = false
        fdPathSeams.forceRenameat = false
      }
    }
  })

  it('lsof output is decoded to bytes: \\xNN, \\\\, \\t, \\n; a caret stays a caret', () => {
    const dec = (s: string) => fdPathFromLsof(`p1\nf5\nn${s}\n`)
    expect(dec('/tmp/B\\xc3\\xbcro agent/s.json')?.equals(Buffer.from('/tmp/Büro agent/s.json'))).toBe(true)
    expect(dec('/tmp/Bu\\xcc\\x88ro/s.json')?.equals(Buffer.from('/tmp/Büro/s.json'))).toBe(true)
    expect(dec('/tmp/back\\\\slash')?.toString()).toBe('/tmp/back\\slash')
    expect(dec('/tmp/tab\\tname')?.toString()).toBe('/tmp/tab\tname')
    expect(dec('/tmp/new\\nline')?.toString()).toBe('/tmp/new\nline')
    expect(dec('/tmp/caret^name')?.toString()).toBe('/tmp/caret^name')
  })
})

describe('R4-3: .mcp.json is read through the checked descriptor', () => {
  const entry = () => mcpEntry(join(REPO, 'apps', 'bridge'), '/home/alex/.config/talos/app')

  it('a link to a protected mcp.json is refused, and nothing of it reaches the agent folder', () => {
    const f = folder()
    const prot = join(f.home, 'mcp.json')
    writeFileSync(prot, '{"mcpServers":{},"secretKey":"sk-live-static"}\n')
    symlinkSync(prot, join(f.dir, '.mcp.json'))
    expect(() => installMcp(f.dir, entry(), false, mcpProtectedRoots(f.home))).toThrow()
    expect(readdirSync(f.dir).filter((n) => n.includes('.bak-') || n.includes('.tmp-'))).toEqual([])
  })

  it(
    'a link flipping between the agent file and a protected mcp.json never lands the protected bytes in the agent folder',
    () => {
      const f = folder()
      const dot = tmp('stale-mcpflip-')
      const safe = join(dot, 'mcp.json')
      const safeText = '{"mcpServers":{"mine":{"command":"x"}}}\n'
      const prot = join(f.home, 'mcp.json')
      const protText = '{"mcpServers":{},"secretKey":"sk-live-flip"}\n'
      writeFileSync(prot, protText)
      const link = join(f.dir, '.mcp.json')
      symlinkSync(safe, link)
      writeFileSync(safe, safeText)
      const stop = flipLink(link, safe, prot)
      try {
        for (let i = 0; i < 40; i++) {
          writeFileSync(safe, safeText)
          try {
            installMcp(f.dir, entry(), false, mcpProtectedRoots(f.home))
          } catch {
            // a refusal is fine
          }
          expect(readFileSync(safe, 'utf8'), `attempt ${i}`).not.toContain('sk-live-flip')
          expect(readFileSync(prot, 'utf8'), `attempt ${i}`).toBe(protText)
        }
      } finally {
        stop()
      }
    },
    t(120_000),
  )
})

describe('R4-4: a second name is refused on every open', () => {
  it('a settings file that is a hard link to a protected file is not read, copied or merged', () => {
    const f = folder()
    const prot = join(f.home, 'prot.json')
    writeFileSync(prot, '{"hooks":{},"secret":"sk-live-hard"}\n')
    const mine = join(f.dir, '.claude', 'settings.json')
    rmSync(mine)
    linkSync(prot, mine)
    const roots = mcpProtectedRoots(f.home)
    for (const write of [false, true]) {
      const c = openChecked(mine, roots, write)
      expect(isProblem(c), `write ${write}`).toBe(true)
      expect((c as { problem: string }).problem).toContain('more than one name')
    }
    expect(() => backupFileChecked(mine, roots)).toThrow('more than one name')
    expect(
      readdirSync(f.dir)
        .concat(readdirSync(join(f.dir, '.claude')))
        .filter((n) => n.includes('.bak-')),
    ).toEqual([])
    const r = repairAgentFolder(envFor(f), f.dir, true, deps(f))
    expect(r.result.notes.join(' ')).toContain('more than one name')
    expect(readFileSync(prot, 'utf8')).toBe('{"hooks":{},"secret":"sk-live-hard"}\n')
  })
})

describe('R4-7 and R4-8: refusing when it cannot tell, and not overwriting another program’s save', () => {
  const world = () => {
    const d = tmp('stale-seam-')
    const home = tmp('stale-seam-home-')
    const file = join(d, 'settings.json')
    writeFileSync(file, '{"a":1}\n')
    return { d, home, file, roots: mcpProtectedRoots(home) }
  }
  const reset = () => {
    fdPathSeams.failAll = false
    fdPathSeams.failNth = 0
    fdPathSeams.calls = 0
    safeSeams.beforeDirOpen = undefined
  }

  it('where the descriptor is cannot be had (lsof missing, slow or failing): nothing is opened for writing, copied or written', () => {
    const w = world()
    fdPathSeams.failAll = true
    try {
      const c = openChecked(w.file, w.roots, true)
      expect(isProblem(c)).toBe(true)
      expect((c as { problem: string }).problem).toContain('cannot tell where the open file is')
    } finally {
      reset()
    }
    expect(readFileSync(w.file, 'utf8')).toBe('{"a":1}\n')
    // opened fine, then the lookup fails when the new file is made: refused, nothing left behind
    const c2 = openChecked(w.file, w.roots, true)
    if (!c2 || isProblem(c2)) throw new Error('expected an open file')
    fdPathSeams.calls = 0
    fdPathSeams.failAll = true
    try {
      expect(() => writeThrough(c2, '{"b":2}\n')).toThrow()
      expect(() => backupChecked(w.file, c2)).toThrow()
    } finally {
      reset()
      closeChecked(c2)
    }
    expect(readFileSync(w.file, 'utf8')).toBe('{"a":1}\n')
    expect(readdirSync(w.d)).toEqual(['settings.json'])
  })

  it('the folder is checked on its own: a folder ABOVE it swapped before it is opened, the error is the folder check’s, and no file is made in the protected folder', () => {
    const d = tmp('stale-dirchk-')
    const home = tmp('stale-dirchk-home-')
    const sub = join(d, 'sub')
    mkdirSync(join(sub, 'dot'), { recursive: true })
    const file = join(sub, 'dot', 'settings.json')
    writeFileSync(file, '{"a":1}\n')
    const prot = join(home, 'guards')
    mkdirSync(join(prot, 'dot'), { recursive: true })
    const c = openChecked(file, mcpProtectedRoots(home), true)
    if (!c || isProblem(c)) throw new Error('expected an open file')
    chmodSync(join(prot, 'dot'), 0o500) // a file made there would fail with its own error, not the folder check's
    safeSeams.beforeDirOpen = () => {
      renameSync(sub, `${sub}.away`)
      symlinkSync(prot, sub)
    }
    try {
      expect(() => writeThrough(c, '{"b":2}\n')).toThrow('changed while it was being checked')
    } finally {
      reset()
      chmodSync(join(prot, 'dot'), 0o700)
      closeChecked(c)
    }
    expect(readdirSync(join(prot, 'dot'))).toEqual([])
  })

  it('a folder swapped for a link to ANOTHER harmless folder is refused too (the folder must be the one that was checked, not only outside the roots)', () => {
    const d = tmp('stale-dirsame-')
    const home = tmp('stale-dirsame-home-')
    const sub = join(d, 'sub')
    mkdirSync(join(sub, 'dot'), { recursive: true })
    const file = join(sub, 'dot', 'settings.json')
    writeFileSync(file, '{"a":1}\n')
    const alt = join(d, 'alt')
    mkdirSync(join(alt, 'dot'), { recursive: true })
    const c = openChecked(file, mcpProtectedRoots(home), true)
    if (!c || isProblem(c)) throw new Error('expected an open file')
    safeSeams.beforeDirOpen = () => {
      renameSync(sub, `${sub}.away`)
      symlinkSync(alt, sub)
    }
    try {
      expect(() => writeThrough(c, '{"b":2}\n')).toThrow('changed while it was being checked')
    } finally {
      reset()
      closeChecked(c)
    }
    expect(readdirSync(join(alt, 'dot'))).toEqual([])
  })

  it('a new file whose place cannot be told is removed, not left empty (the temp file and the backup)', () => {
    for (const what of ['write', 'backup']) {
      const w = world()
      const c = openChecked(w.file, w.roots, true)
      if (!c || isProblem(c)) throw new Error('expected an open file')
      fdPathSeams.calls = 0
      fdPathSeams.failNth = 2 // the folder check is the first lookup, the new file's is the second
      try {
        expect(() => (what === 'write' ? writeThrough(c, '{"b":2}\n') : backupChecked(w.file, c)), what).toThrow()
      } finally {
        reset()
        closeChecked(c)
      }
      expect(readdirSync(w.d), what).toEqual(['settings.json'])
      expect(readFileSync(w.file, 'utf8')).toBe('{"a":1}\n')
    }
  })

  it('a file another program saved since it was read is not replaced (its size, time or inode changed)', () => {
    for (const how of ['in place', 'renamed over']) {
      const w = world()
      const c = openChecked(w.file, w.roots, true)
      if (!c || isProblem(c)) throw new Error('expected an open file')
      if (how === 'in place') writeFileSync(w.file, '{"saved":"by another program, longer than before"}\n')
      else {
        writeFileSync(`${w.file}.theirs`, '{"saved":1}\n')
        renameSync(`${w.file}.theirs`, w.file)
      }
      const theirs = readFileSync(w.file, 'utf8')
      expect(() => writeThrough(c, '{"b":2}\n'), how).toThrow('changed by another program')
      closeChecked(c)
      expect(readFileSync(w.file, 'utf8'), how).toBe(theirs)
      expect(
        readdirSync(w.d).filter((n) => n.includes('.tmp-')),
        how,
      ).toEqual([])
    }
  })
})
