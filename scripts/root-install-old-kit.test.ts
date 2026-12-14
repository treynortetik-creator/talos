// The beta user's first install: an agent folder from an OLD Agent Kit, with the root ./install.sh run over it later, then the
// 0.1.11 Mac app. Today's ./install.sh used to print "Plan only" and exit 0 there, so the app took it for done; no talos-app
// server reached .mcp.json, no bridge started, no status.json appeared.
//
// The folder is built from a real old kit: `git archive` of the commit that imported the kit into this repo (437bf4e5a,
// 2026-11-03, kit/VERSION 1.2.0-cli, before the plugin layout of 11-04), installed by THAT kit's own install.sh into a sandbox
// HOME. The kit 1.1.0 files the beta user started from are not in this repository's history (the import is its oldest commit), so
// this commit is the nearest real kit: it has the same files the beta folder had (APPLE-NOTES.md, UPGRADE.md, VERSION, hooks/,
// jobs/, scripts/). Then, as on her Mac: VERSION says 1.1.0 and .talos-version is gone (kits before 1.2 never stamped one: see
// kit/scripts/upgrade.sh), and what the root ./install.sh of 11-03 or later left: start-talos.sh with "# talos-clone: <path>" naming
// a clone that no longer exists (install.sh, "Written by the Talos install.sh."), a .mcp.json whose talos-app server runs that
// old clone and a bun that is gone beside a server of the owner's, and pid files of programs that are not running.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { REPO, run, type Sandbox, sandbox, treeHash } from './root-install-harness.ts'

vi.setConfig({ testTimeout: scaled(180_000), hookTimeout: scaled(180_000) })

const OLD_KIT_COMMIT = '437bf4e5a'
const OLD_CLONE = '/home/alex/gone/talos-app'
const NO_GATE = { TALOS_INSTALL_GATE_CMD: 'true' }
const CLI = join(REPO, 'apps', 'bridge', 'src', 'cli.ts')

function sh(sb: Sandbox, cmd: string, env: Record<string, string> = {}) {
  const r = spawnSync('bash', ['-c', cmd], {
    encoding: 'utf8',
    env: {
      PATH: sb.bin,
      HOME: sb.home,
      GIT_CONFIG_GLOBAL: '/dev/null',
      PYTHONDONTWRITEBYTECODE: '1',
      TALOS_INSTALL_OS: 'Darwin',
      TALOS_FORCE_ARCH: 'arm64',
      TALOS_INSTALL_MEMSEARCH_DEFAULT: 'off',
      TALOS_MEMSEARCH_NO_UV_FETCH: '1',
      ...env,
    },
  })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}

let src: string
beforeAll(() => {
  src = join(sandbox().root, 'old-kit')
  mkdirSync(src)
  const archive = spawnSync('bash', ['-c', `git -C "${REPO}" archive ${OLD_KIT_COMMIT} kit | tar -x -C "${src}"`], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '' },
  })
  expect(archive.status, archive.stderr).toBe(0)
})

/** The folder the beta user had, freshly installed into this case's own HOME. */
function betaFolder(sb: Sandbox, opts: { stamped?: boolean } = {}): string {
  const dir = join(sb.home, 'talos-agent')
  const kit = sh(sb, `bash "${join(src, 'kit', 'install.sh')}" --agent-dir "${dir}" --no-chronos --no-jobs`)
  expect(kit.code, kit.out).toBe(0)
  // the owner's own files
  writeFileSync(
    join(dir, 'CLAUDE.md'),
    `${readFileSync(join(dir, 'CLAUDE.md'), 'utf8')}\n## My own rule\nNever rename my projects.\n`,
  )
  writeFileSync(join(dir, 'memory', '2026-11-30.md'), '# 2026-11-30\nA real working day.\n')
  // kit 1.1.0: a VERSION file, no .talos-version
  if (!opts.stamped) rmSync(join(dir, '.talos-version'))
  writeFileSync(join(dir, 'VERSION'), '1.1.0\n')
  for (const f of ['APPLE-NOTES.md', 'UPGRADE.md']) expect(existsSync(join(dir, f)), f).toBe(true)
  // a hook registration that went missing, as in every kit folder that missed an update
  const settings = JSON.parse(readFileSync(join(dir, '.claude', 'settings.json'), 'utf8'))
  for (const groups of Object.values(settings.hooks ?? {}) as { hooks: { command: string }[] }[][])
    for (const g of groups) g.hooks = g.hooks.filter((h) => !h.command.includes('pre-tool-guard'))
  writeFileSync(join(dir, '.claude', 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`)
  // what the root ./install.sh of that time left, pointing at a clone that is gone
  writeFileSync(
    join(dir, 'start-talos.sh'),
    `#!/usr/bin/env bash\n# Written by the Talos install.sh. Re-run ./install.sh to refresh it; delete it any time.\n# talos-clone: ${OLD_CLONE}\n# Starts the agent with the talos-app channel and the Talos mod (--plugin-dir). Extra arguments go to claude.\nexec bun --no-env-file run ${OLD_CLONE}/apps/bridge/src/cli.ts start --agent-dir ${dir} -- --plugin-dir ${OLD_CLONE}/plugins/talos-app-mod "$@"\n`,
    { mode: 0o755 },
  )
  writeFileSync(
    join(dir, '.mcp.json'),
    JSON.stringify(
      {
        mcpServers: {
          'my-own-server': { command: 'my-server', args: ['--x'] },
          'talos-app': {
            command: '/home/alex/.bun/bin/bun',
            args: [
              '--no-env-file',
              `--config=${OLD_CLONE}/apps/bridge/bunfig.toml`,
              `${OLD_CLONE}/apps/bridge/src/server.ts`,
            ],
            env: { TALOS_APP_HOME: join(sb.home, '.config', 'talos', 'app') },
          },
        },
      },
      null,
      2,
    ),
  )
  const bridgeHome = join(sb.home, '.config', 'talos', 'app')
  mkdirSync(bridgeHome, { recursive: true })
  writeFileSync(join(bridgeHome, 'bridge.pid'), JSON.stringify({ pid: 4_000_000, started_at: 'old', instance: 'x' }))
  writeFileSync(join(bridgeHome, 'bot.pid'), '4000000\n')
  return dir
}

const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex')
const OWNER_FILES = ['CLAUDE.md', 'VERSION', 'memory/2026-11-30.md']

function verifyRepaired(sb: Sandbox, dir: string) {
  const mcp = JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf8'))
  expect(mcp.mcpServers['my-own-server']).toEqual({ command: 'my-server', args: ['--x'] })
  const entry = mcp.mcpServers['talos-app']
  expect(entry.args).toEqual([
    '--no-env-file',
    `--config=${REPO}/apps/bridge/bunfig.toml`,
    `${REPO}/apps/bridge/src/server.ts`,
  ])
  expect(existsSync(entry.command)).toBe(true)
  const launch = readFileSync(join(dir, 'start-talos.sh'), 'utf8')
  expect(launch).toContain(`# talos-clone: ${REPO}\n`)
  expect(launch).not.toContain(OLD_CLONE)
  const bridgeHome = join(sb.home, '.config', 'talos', 'app')
  expect(existsSync(join(bridgeHome, 'bridge.pid'))).toBe(false)
  expect(existsSync(join(bridgeHome, 'bot.pid'))).toBe(false)
  const settings = readFileSync(join(dir, '.claude', 'settings.json'), 'utf8')
  expect(settings).toContain('pre-tool-guard')
}

describe('an agent folder from an old kit, with an old clone named in it', () => {
  it('install.sh exits 10 with one plain line and changes nothing; repair-agent-folder --yes then makes it launch', () => {
    const sb = sandbox()
    const dir = betaFolder(sb)
    const before = treeHash(dir)
    const owner = OWNER_FILES.map((f) => sha(join(dir, f)))
    const bridgeBefore = readdirSync(join(sb.home, '.config', 'talos', 'app')).sort()

    const r = run(sb, ['--agent-dir', dir, '--no-app'], NO_GATE)
    expect(r.code, r.out).toBe(10)
    expect(r.stderr).toContain('is from an older Talos and has to be updated to start. Nothing was changed.')
    expect(r.stderr).toContain('--apply --yes')
    expect(treeHash(dir)).toBe(before)
    expect(readdirSync(join(sb.home, '.config', 'talos', 'app')).sort()).toEqual(bridgeBefore)

    // the repair, asked first (nothing written), then with the yes
    const cli = (extra: string[]) =>
      sh(sb, `bun --no-env-file run "${CLI}" repair-agent-folder "${dir}" --json ${extra.join(' ')}`)
    const dry = cli([])
    expect(dry.code, dry.out).toBe(10)
    expect(JSON.parse(dry.out.trim().split('\n').pop() ?? '').needs_consent).toBe(true)
    expect(treeHash(dir)).toBe(before)
    const done = cli(['--yes'])
    expect(done.code, done.out).toBe(0)
    const result = JSON.parse(done.out.trim().split('\n').pop() ?? '')
    expect(result.ok).toBe(true)
    expect(result.verified).toBe(true)
    expect(result.changed.length).toBeGreaterThanOrEqual(4)
    verifyRepaired(sb, dir)
    expect(OWNER_FILES.map((f) => sha(join(dir, f)))).toEqual(owner)

    // a second run changes nothing
    const settled = treeHash(dir)
    const again = cli(['--yes'])
    expect(again.code, again.out).toBe(0)
    expect(JSON.parse(again.out.trim().split('\n').pop() ?? '').changed).toEqual([])
    expect(treeHash(dir)).toBe(settled)
  })

  it('install.sh --apply --yes carries the folder onto this kit and runs the repair itself, with no terminal', () => {
    const sb = sandbox()
    const dir = betaFolder(sb)
    const owner = OWNER_FILES.filter((f) => f !== 'VERSION').map((f) => sha(join(dir, f)))
    const r = run(sb, ['--agent-dir', dir, '--no-app', '--apply', '--yes'], NO_GATE)
    expect(r.code, r.out).toBe(0)
    expect(r.out).not.toContain('left for you')
    verifyRepaired(sb, dir)
    expect(OWNER_FILES.filter((f) => f !== 'VERSION').map((f) => sha(join(dir, f)))).toEqual(owner)
    expect(statSync(join(dir, '.talos-version')).isFile()).toBe(true)
  })
})

describe('a thinner old folder (hooks/, jobs/, VERSION and the launch script, no CLAUDE.md, memory/ or scripts/)', () => {
  /** install.sh used to refuse this folder ("not a Talos agent", exit 1): now it needs your OK, like the whole one. */
  function thin(sb: Sandbox): string {
    const dir = betaFolder(sb)
    for (const n of ['CLAUDE.md', 'memory', 'scripts']) rmSync(join(dir, n), { recursive: true, force: true })
    return dir
  }

  it('exits 10 with the same line as the whole folder, and changes nothing', () => {
    const sb = sandbox()
    const dir = thin(sb)
    const before = treeHash(dir)
    const r = run(sb, ['--agent-dir', dir, '--no-app'], NO_GATE)
    expect(r.code, r.out).toBe(10)
    expect(r.stderr).toContain('is from an older Talos and has to be updated to start. Nothing was changed.')
    expect(r.stderr).toContain('--apply --yes')
    expect(treeHash(dir)).toBe(before)
    // --apply alone is not the owner's yes either
    const half = run(sb, ['--agent-dir', dir, '--no-app', '--apply'], NO_GATE)
    expect(half.code, half.out).toBe(10)
    expect(treeHash(dir)).toBe(before)
  })

  it('--apply --yes runs the repair itself, with no terminal, and the talos-app server launches', () => {
    const sb = sandbox()
    const dir = thin(sb)
    const r = run(sb, ['--agent-dir', dir, '--no-app', '--apply', '--yes'], NO_GATE)
    expect(r.code, r.out).toBe(0)
    verifyRepaired(sb, dir)
  })
})

/** The kit's own files that must come out of every run byte for byte (the folder's copies equal the kit's). */
const KIT_FILES = ['APPLE-NOTES.md', 'UPGRADE.md']

describe('settling, stamped folders, and what is taken for an old kit', () => {
  it('the 11-03 installer stamped .talos-version first: a stamped folder with the old clone named is exit 10, then --apply --yes repairs it', () => {
    const sb = sandbox()
    const dir = betaFolder(sb, { stamped: true })
    expect(existsSync(join(dir, '.talos-version'))).toBe(true)
    const before = treeHash(dir)
    const kit = KIT_FILES.map((f) => sha(join(dir, f)))
    const plan = run(sb, ['--agent-dir', dir, '--no-app'], NO_GATE)
    expect(plan.code, plan.out).toBe(10)
    expect(plan.stderr).toContain('is from an older Talos and has to be updated to start. Nothing was changed.')
    expect(plan.stderr).toContain('--apply --yes')
    expect(treeHash(dir)).toBe(before)
    for (const extra of [['--apply'], ['--yes']]) {
      const r = run(sb, ['--agent-dir', dir, '--no-app', ...extra], NO_GATE)
      expect(r.code, `${extra}: ${r.out}`).toBe(10)
      expect(treeHash(dir)).toBe(before)
    }
    const done = run(sb, ['--agent-dir', dir, '--no-app', '--apply', '--yes'], NO_GATE)
    expect(done.code, done.out).toBe(0)
    verifyRepaired(sb, dir)
    expect(KIT_FILES.map((f) => sha(join(dir, f)))).toEqual(kit)
    // and it stays settled
    const again = run(sb, ['--agent-dir', dir, '--no-app', '--yes'], NO_GATE)
    expect(again.code, again.out).toBe(0)
  })

  it('a whole old folder and a thinner one both settle: after --apply --yes a plain rerun exits 0; the kit files are unchanged', () => {
    for (const thin of [false, true]) {
      const sb = sandbox()
      const dir = betaFolder(sb)
      if (thin)
        for (const n of ['CLAUDE.md', 'memory', 'scripts']) rmSync(join(dir, n), { recursive: true, force: true })
      const kit = KIT_FILES.map((f) => sha(join(dir, f)))
      const done = run(sb, ['--agent-dir', dir, '--no-app', '--apply', '--yes'], NO_GATE)
      expect(done.code, `thin=${thin}: ${done.out}`).toBe(0)
      expect(done.out).not.toContain('Done. Next')
      expect(existsSync(join(dir, '.talos-version'))).toBe(true)
      // the carry upgrades the kit's own files to this kit's copy; nothing else ever lands in them
      for (const [i, f] of KIT_FILES.entries()) expect([kit[i], sha(join(REPO, 'kit', f))]).toContain(sha(join(dir, f)))
      const again = run(sb, ['--agent-dir', dir, '--no-app', '--yes'], NO_GATE)
      expect(again.code, `thin=${thin} rerun: ${again.out}`).toBe(0)
      // after the install the sealed kit release exists (the thread hook reads only it), and the layout move is the one thing
      // left, waiting for the owner's yes: the honest state, not "nothing to do"
      expect(
        existsSync(
          join(sb.home, '.local', 'share', 'talos', 'kit', 'current', 'talos-kit', '.claude-plugin', 'plugin.json'),
        ),
      ).toBe(true)
      const baks = () => readdirSync(dir).filter((n) => n.startsWith('start-talos.sh.bak')).length
      const baksBefore = baks()
      const rp = sh(sb, `bun --no-env-file run "${CLI}" repair-agent-folder "${dir}" --json`)
      const j = JSON.parse(rp.out.trim().split('\n').pop() ?? '')
      expect(j.would_change, rp.out).toEqual(['moved the old file layout onto the plugin layout'])
      expect(j.changed).toEqual([])
      expect(j.verified).toBe(true)
      // the owner's yes makes that move, and then the repair has nothing left to do
      const yes = sh(sb, `bun --no-env-file run "${CLI}" repair-agent-folder "${dir}" --json --yes`)
      expect(yes.code, `thin=${thin} repair --yes: ${yes.out}`).toBe(0)
      expect(JSON.parse(yes.out.trim().split('\n').pop() ?? '').changed).toEqual([
        'moved the old file layout onto the plugin layout',
      ])
      const after = sh(sb, `bun --no-env-file run "${CLI}" repair-agent-folder "${dir}" --json`)
      const ja = JSON.parse(after.out.trim().split('\n').pop() ?? '')
      expect(ja.would_change, after.out).toEqual([])
      expect(ja.verified).toBe(true)
      expect(baks()).toBe(baksBefore) // and the launcher is not rewritten again
    }
  })

  it('a folder with only a VERSION file and hooks/ (any project has those) is still refused, not taken', () => {
    const sb = sandbox()
    const dir = join(sb.home, 'some-project')
    mkdirSync(join(dir, 'hooks'), { recursive: true })
    writeFileSync(join(dir, 'VERSION'), '3.2.1\n')
    writeFileSync(join(dir, 'hooks', 'pre-commit'), '#!/bin/sh\n')
    const before = treeHash(dir)
    for (const extra of [[], ['--apply', '--yes']]) {
      const r = run(sb, ['--agent-dir', dir, '--no-app', ...extra], NO_GATE)
      expect(r.code, r.out).toBe(1)
      expect(r.stderr).toContain('is not a Talos agent')
    }
    expect(treeHash(dir)).toBe(before)
  })

  it('an old folder under ~/Documents gets the same place check as a 1.x folder: refused with --apply --yes', () => {
    const sb = sandbox()
    const dir = betaFolder(sb)
    const moved = join(sb.home, 'Documents', 'talos-agent')
    mkdirSync(join(sb.home, 'Documents'))
    spawnSync('mv', [dir, moved])
    for (const n of ['CLAUDE.md', 'memory', 'scripts']) rmSync(join(moved, n), { recursive: true, force: true }) // the thinner shape, the one the old light path took
    const r = run(sb, ['--agent-dir', moved, '--no-app', '--apply', '--yes'], NO_GATE)
    expect(r.code, r.out).toBe(1)
    expect(r.stderr).toContain('inside Desktop, Documents or Downloads')
  })
})

describe('a session run and the plan wording', () => {
  it('under CLAUDECODE or a worker nonce, --apply --yes stops before the first write: one plain line, exit 1, nothing left behind', () => {
    for (const stamped of [false, true]) {
      for (const v of [{ CLAUDECODE: '1' }, { TALOS_APP_WORKER_NONCE: 'n' }]) {
        const sb = sandbox()
        const dir = betaFolder(sb, { stamped })
        const before = treeHash(dir)
        const r = run(sb, ['--agent-dir', dir, '--no-app', '--apply', '--yes'], { ...NO_GATE, ...v })
        expect(r.code, `stamped=${stamped} ${JSON.stringify(v)}: ${r.out}`).toBe(1)
        expect(r.stderr).toContain('not from an agent session. Nothing was changed.')
        expect(existsSync(join(dir, '.talos-carry'))).toBe(false)
        expect(treeHash(dir)).toBe(before)
      }
    }
  })

  it("the carry's plan names that the kit's own notes are replaced and where the old copies are kept", () => {
    const sb = sandbox()
    const dir = betaFolder(sb)
    // an older copy of the two notes, as an older kit had them
    for (const f of KIT_FILES) writeFileSync(join(dir, f), `${readFileSync(join(dir, f), 'utf8')}\nan older line\n`)
    const before = treeHash(dir)
    const r = run(sb, ['--agent-dir', dir, '--no-app'], NO_GATE)
    expect(r.code, r.out).toBe(10)
    for (const f of KIT_FILES)
      expect(r.out).toContain(`${f} is replaced by this kit's copy; the old copy is kept in the backup folder`)
    expect(treeHash(dir)).toBe(before)
  })
})

describe('the stamped path shows the repair before it asks', () => {
  it('exit 10 prints the repair plan (the pairing it would drop, the hooks it would remove); --apply --yes keeps a copy of every file it changes and does not move the layout', () => {
    const sb = sandbox()
    const dir = betaFolder(sb, { stamped: true })
    // the talos-app server had a Talos home of its own, and a guard hook of a gone install sits in settings.local.json
    const mcpPath = join(dir, '.mcp.json')
    const mcp = JSON.parse(readFileSync(mcpPath, 'utf8'))
    mcp.mcpServers['talos-app'].env = { TALOS_APP_HOME: '/home/alex/other-home' }
    writeFileSync(mcpPath, JSON.stringify(mcp, null, 2))
    const gen = join(sb.root, 'gen-hook.ts')
    writeFileSync(
      gen,
      `import { hookCommand } from '${REPO}/apps/bridge/src/guards/install.ts'\nprocess.stdout.write(hookCommand('/home/alex/gone/bin/bun', '/home/alex/gone/talos-app', '/home/alex/rules.json', 'abc123'))\n`,
    )
    const hook = sh(sb, `bun --no-env-file "${gen}"`).out
    const local = join(dir, '.claude', 'settings.local.json')
    writeFileSync(
      local,
      `${JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: hook }] }] } }, null, 2)}\n`,
    )
    const mcpBefore = readFileSync(mcpPath, 'utf8')
    const localBefore = readFileSync(local, 'utf8')
    const before = treeHash(dir)

    const plan = run(sb, ['--agent-dir', dir, '--no-app'], NO_GATE)
    expect(plan.code, plan.out).toBe(10)
    expect(plan.out).toContain('To fix your agent folder, Talos would:')
    expect(plan.out).toContain('holds a phone pairing')
    expect(plan.out).toContain('stale hook in .claude/settings.local.json (PreToolUse)')
    expect(plan.stderr).toContain('--apply --yes')
    expect(treeHash(dir)).toBe(before)

    const done = run(sb, ['--agent-dir', dir, '--no-app', '--apply', '--yes'], NO_GATE)
    expect(done.code, done.out).toBe(0)
    const names = readdirSync(dir)
    const mcpBak = names.find((n) => n.startsWith('.mcp.json.bak-')) as string
    expect(readFileSync(join(dir, mcpBak), 'utf8')).toBe(mcpBefore)
    const localBak = readdirSync(join(dir, '.claude')).find((n) => n.startsWith('settings.local.json.bak-')) as string
    expect(readFileSync(join(dir, '.claude', localBak), 'utf8')).toBe(localBefore)
    expect(readFileSync(local, 'utf8')).not.toContain('gone/bin/bun')
    // no plugin-layout move on this path: hooks/ is still the real folder
    expect(lstatSync(join(dir, 'hooks')).isSymbolicLink()).toBe(false)
  })
})

describe('the beta tester’s likely case: a stamped folder, an old clone, and guards from the old clone', () => {
  it('--apply --yes reaches exit 0 with the guards reinstalled from this clone, and the guard hook then works (it denied everything before)', () => {
    const sb = sandbox()
    const dir = betaFolder(sb, { stamped: true })
    const talosHome = join(sb.home, '.config', 'talos', 'app')
    // guards installed from a clone that is gone: install-guards run from a stand-in clone, then the clone removed
    const oldClone = join(sb.root, 'old-clone')
    mkdirSync(join(oldClone, 'apps', 'bridge', 'src'), { recursive: true })
    writeFileSync(join(oldClone, 'apps', 'bridge', 'src', 'cli.ts'), '// stand-in\n')
    writeFileSync(join(oldClone, 'apps', 'bridge', 'bunfig.toml'), '')
    const gen = join(sb.root, 'gen-guards.ts')
    writeFileSync(
      gen,
      `import { runInstallGuards } from '${REPO}/apps/bridge/src/guards/install.ts'\nconst rc = runInstallGuards({ home: '${talosHome}', checkout: '${oldClone}', claudeHome: '${sb.home}/.claude', userHome: '${sb.home}' }, [], { out() {}, err(l) { console.error(l) } })\nprocess.exit(rc)\n`,
    )
    const installed = sh(sb, `bun --no-env-file "${gen}"`)
    expect(installed.code, installed.out).toBe(0)
    rmSync(oldClone, { recursive: true, force: true })

    const hookOf = () => {
      const settings = JSON.parse(readFileSync(join(talosHome, 'guards', 'settings.json'), 'utf8'))
      return settings.hooks.PreToolUse[0].hooks[0].command as string
    }
    const callHook = (command: string) => {
      const r = spawnSync('bash', ['-c', command], {
        encoding: 'utf8',
        input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }),
        env: { PATH: sb.bin, HOME: sb.home, TALOS_APP_HOME: talosHome },
      })
      return { code: r.status, out: `${r.stdout}${r.stderr}` }
    }
    // before: the hook cannot start and says so for every command
    const before = callHook(hookOf())
    expect(before.out).toContain('Talos is restarting the session')

    const plan = run(sb, ['--agent-dir', dir, '--no-app'], NO_GATE)
    expect(plan.code, plan.out).toBe(10)
    expect(plan.out).toContain('re-installed the guard hook from this Talos')

    const done = run(sb, ['--agent-dir', dir, '--no-app', '--apply', '--yes'], NO_GATE)
    expect(done.code, done.out).toBe(0)
    verifyRepaired(sb, dir)
    // after: the guards are pinned to this clone, and the hook lets an ordinary command through
    const command = hookOf()
    expect(command).toContain(`${REPO}/apps/bridge/src/cli.ts`)
    expect(command).not.toContain(oldClone)
    const after = callHook(command)
    expect(after.out).not.toContain('Talos is restarting the session')
    expect(after.out).not.toContain('permissionDecision')
    expect(after.code).toBe(0)
  })
})
