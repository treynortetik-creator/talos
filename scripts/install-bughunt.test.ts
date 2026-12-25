// The installers' bug-hunt findings of 2026-11-10 (docs/audits/2026-11-10-bughunt-triage.md, package P-C1): ./install.sh and
// kit/install.sh. Each test states the correct behaviour. Harness: root-install-harness.ts.
// mac-list: it drives the installers as a Mac (TALOS_INSTALL_OS=Darwin), so CI's Macs run it too.
// gate-reads: install.sh kit/* scripts/install-*.sh
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { firstInstall, flag, REPO, run, type Sandbox, sandbox, which } from './root-install-harness.ts'

vi.setConfig({ testTimeout: scaled(180_000) }) // whole installs

const KIT = join(REPO, 'kit')
const sh = (sb: Sandbox, argv: string[]) => {
  const r = spawnSync(argv[0] as string, argv.slice(1), {
    encoding: 'utf8',
    cwd: REPO,
    env: {
      PATH: sb.bin,
      HOME: sb.home,
      GIT_CONFIG_GLOBAL: '/dev/null',
      TALOS_INSTALL_OS: 'Darwin',
      TALOS_FORCE_ARCH: 'arm64',
    },
  })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}
const installed = () => {
  const { sb, first } = firstInstall(['--no-app', '--yes'])
  expect(first.code, first.out).toBe(0)
  return sb
}

describe('installers: the 2026-11-10 bug hunt (P-C1)', () => {
  // FINDING C2: start-talos.sh ran `bun run .../cli.ts start`: bun loads the .env of the folder it is started from, so the agent
  // folder's secrets reached claude, though docs/SETUP.md says talos-app never loads that .env.
  it('C2: start-talos.sh and the talos-app command start talos-app without loading a .env', () => {
    const sb = installed()
    for (const f of [join(sb.agent, 'start-talos.sh'), join(sb.home, '.local', 'bin', 'talos-app')])
      expect(readFileSync(f, 'utf8'), f).toMatch(/^exec \S*(bun'?|\$BUN") --no-env-file /m)
    // bun itself: with the flag, a .env beside it is not read
    writeFileSync(join(sb.root, '.env'), 'TALOS_LEAK_PROBE=from-dotenv\n')
    const probe = spawnSync(
      which('bun') as string,
      ['--no-env-file', '-e', 'console.log(process.env.TALOS_LEAK_PROBE ?? "unset")'],
      { cwd: sb.root, encoding: 'utf8', env: { PATH: sb.bin, HOME: sb.home } },
    )
    expect(probe.stdout.trim()).toBe('unset')
  })

  // FINDING 1: kit/install.sh stamps .talos-version before it renders the default CLAUDE.md. A render that fails must stop the install
  // at verify-install, and the re-run must finish it, not call it "already a Talos agent" over the shipped placeholder.
  it('F1: a fresh install whose CLAUDE.md was not rendered fails, and the re-run finishes and commits it', () => {
    const sb = sandbox()
    writeFileSync(flag(sb, 'fail-render'), '')
    const first = run(sb, ['--no-app', '--yes'])
    expect(first.code, first.out).toBe(1)
    expect(first.stderr).toContain('verify-install')
    expect(first.stderr).toContain('run ./install.sh again')
    rmSync(flag(sb, 'fail-render')) // the owner fixed the problem and follows the advice
    const again = run(sb, ['--no-app', '--yes'])
    expect(again.code, again.out).toBe(0)
    expect(readFileSync(join(sb.agent, 'CLAUDE.md'), 'utf8')).not.toContain('talos:placeholder')
    const head = sh(sb, ['git', '-C', sb.agent, 'show', 'HEAD:CLAUDE.md'])
    expect(head.code, head.out).toBe(0)
    expect(head.out).not.toContain('talos:placeholder')
  })

  // F1's other side: a CLAUDE.md the owner wrote in (even one that still carries the marker) is theirs.
  it('F1b: an owner-tuned CLAUDE.md that still carries the placeholder marker is an installed agent', () => {
    const sb = installed()
    writeFileSync(join(sb.agent, 'CLAUDE.md'), '# Mine\n\n<!-- talos:placeholder --> (I quote it in my notes)\n')
    const again = run(sb, ['--no-app', '--yes'])
    expect(again.out).toContain('already a Talos agent')
    expect(again.out).not.toContain('did not finish')
    expect(readFileSync(join(sb.agent, 'CLAUDE.md'), 'utf8')).toContain('# Mine')
  })

  // FINDING 3: a path that reaches the clone through a link, or a . or .. that mkdir would resolve after the check
  it('F3: an agent folder that reaches the clone through a symlink, or by a .. in a part that is not there yet, is refused', () => {
    const sb = sandbox()
    symlinkSync(REPO, join(sb.root, 'link-to-clone'))
    for (const [dir, says] of [
      [join(sb.root, 'link-to-clone', 'zz-bughunt-agent'), 'inside this clone'],
      [`${sb.root}/nope/../../x`, '. or ..'],
    ] as const) {
      const r = run(sb, ['--no-app', '--dry-run', '--agent-dir', dir])
      expect(r.code, r.out).toBe(1)
      expect(r.out).toContain(says)
    }
    expect(existsSync(join(REPO, 'zz-bughunt-agent'))).toBe(false)
  })

  // FINDING 4: a pnpm install that was interrupted leaves both node_modules folders, so every re-run skipped pnpm install and then
  // died in step 5 with bun's "Cannot find module".
  it('F4: node_modules folders left by an interrupted pnpm install are not taken for a finished install', () => {
    const sb = sandbox()
    const clone = join(sb.root, 'clone')
    for (const d of ['plugins/talos-app-mod', 'apps/bridge/node_modules', 'node_modules', 'scripts'])
      mkdirSync(join(clone, d), { recursive: true })
    copyFileSync(join(REPO, 'install.sh'), join(clone, 'install.sh'))
    for (const f of readdirSync(join(REPO, 'scripts')).filter((n) => /^install-.*\.sh$/.test(n)))
      copyFileSync(join(REPO, 'scripts', f), join(clone, 'scripts', f))
    symlinkSync(KIT, join(clone, 'kit'))
    const r = run(sb, ['--no-app', '--dry-run'], {}, { script: join(clone, 'install.sh') })
    expect(r.code, r.out).toBe(0)
    expect(r.out).not.toContain('already done: pnpm install')
    expect(r.out).toContain('would: pnpm install --frozen-lockfile')
  })

  // FINDING 5: on an agent that exists, kit/install.sh named upgrade.sh, which refuses the plugin layout every agent has: a dead end.
  it('F5: the upgrade command kit/install.sh prints for an existing agent is the one for its layout', () => {
    const sb = installed()
    const second = sh(sb, ['bash', join(KIT, 'install.sh'), '--agent-dir', sb.agent, '--no-chronos'])
    expect(second.code).toBe(1)
    expect(second.out).not.toContain('upgrade.sh')
    // the release updater, by its path (no installer puts a `talos` command on PATH), with the agent folder quoted
    const line = second.out.split('\n').find((l) => l.includes('bin/talos-update'))
    expect(line, second.out).toBeDefined()
    const words = sh(sb, ['bash', '-c', `set -- ${line}; printf '%s\\n' "$@"`])
      .out.split('\n')
      .filter(Boolean)
    expect(existsSync(words[0] as string), words[0]).toBe(true)
    expect(words.slice(1, 5)).toEqual(['update', '--agent', sb.agent, '--dry-run'])
    expect(sh(sb, words).out).not.toMatch(/command not found|No such file|unrecognized arguments/)
    // and the copying upgrader still refuses this layout, as it should
    expect(sh(sb, ['bash', join(KIT, 'scripts', 'upgrade.sh'), '--into', sb.agent, '--dry-run']).code).not.toBe(0)
  })

  // FINDING 6: the kit was copied into the agent folder before plugin-release.py was asked whether the release can be built. When the
  // kit changed without a VERSION bump, the build is refused after the copy, and "move it aside and run again" loops.
  it('F6: a release that cannot be built is found out before anything is copied into the new agent folder', () => {
    const sb = installed()
    const kit = join(sb.root, 'kit')
    cpSync(KIT, kit, { recursive: true })
    appendFileSync(join(kit, 'scripts', 'wiki-search.sh'), '# a later fix, same VERSION\n')
    const second = join(sb.home, 'second-agent')
    const two = sh(sb, ['bash', join(kit, 'install.sh'), '--agent-dir', second, '--no-chronos'])
    expect(two.code, two.out).not.toBe(0)
    expect(existsSync(second) ? readdirSync(second) : [], two.out).toEqual([])
  })

  it('a first install that stopped at step 5 still gets the phone memory browser on the rerun', () => {
    const sb = sandbox()
    // step 5's `talos-app init` fails while the flag file exists; every other bun call is the real one
    const bun = join(sb.bin, 'bun')
    const real = realpathSync(bun)
    rmSync(bun)
    writeFileSync(
      bun,
      `#!/bin/sh\nif [ -f "${flag(sb, 'fail-init')}" ]; then case " $* " in *" init "*) echo "init failed" >&2; exit 1 ;; esac; fi\nexec "${real}" "$@"\n`,
      { mode: 0o755 },
    )
    writeFileSync(flag(sb, 'fail-init'), '')
    const args = ['--no-app', '--yes', '--relay-url', 'https://relay.example.com']
    const memoryJson = join(sb.home, '.config', 'talos', 'app', 'memory.json')
    const first = run(sb, args)
    expect(first.code, first.out).toBe(1)
    expect(first.out).toContain('the bridge installer (apps/bridge/scripts/install.sh) failed.')
    expect(existsSync(memoryJson), first.out).toBe(false)
    rmSync(flag(sb, 'fail-init'))
    const again = run(sb, args)
    expect(again.code, again.out).toBe(0)
    expect(existsSync(memoryJson), again.out).toBe(true)
  })
})
