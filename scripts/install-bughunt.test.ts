// The installers' bug-hunt findings of 2026-11-10 (package P-C1): ./install.sh and
// kit/install.sh. Each test states the correct behaviour. Harness: root-install-harness.ts.
// mac-list: it drives the installers as a Mac (TALOS_INSTALL_OS=Darwin), so CI's Macs run it too.
// gate-reads: install.sh kit/* scripts/install-*.sh
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { flag, REPO, run, type Sandbox, sandbox } from './root-install-harness.ts'

vi.setConfig({ testTimeout: scaled(180_000) })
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

describe('installers: the 2026-11-10 bug hunt (P-C1)', () => {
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
})
