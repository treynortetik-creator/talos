// The `talos` command (docs/SETUP.md "Upgrading": talos update, rollback, restore): kit/install.sh puts a two-line wrapper in
// ~/.local/bin that runs the active release's updater.
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { mac, REPO, sandbox } from './root-install-harness.ts'

it("installs the working updater and respects an owner's replacement", () => {
  const sb = sandbox()
  const talos = join(sb.home, '.local', 'bin', 'talos')
  mkdirSync(join(sb.home, '.local', 'bin'), { recursive: true })

  const env = {
    PATH: sb.bin,
    HOME: sb.home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    ...mac,
    TALOS_INSTALL_MEMSEARCH_DEFAULT: 'off',
    TALOS_FORCE_ARCH: 'arm64',
  }
  const install = (...args: string[]) => {
    const r = spawnSync('bash', [join(REPO, 'kit/install.sh'), '--agent-dir', sb.agent, '--no-chronos', ...args], {
      cwd: REPO,
      env,
      encoding: 'utf8',
    })
    expect(r.status, r.stdout + r.stderr).toBe(0)
  }
  install()
  const help = spawnSync(talos, ['--help'], { cwd: REPO, env, encoding: 'utf8' })
  expect(help.status, help.stderr).toBe(0)
  expect(help.stdout + help.stderr).toMatch(/update/)
  writeFileSync(talos, '#!/bin/sh\necho mine\n')
  install('--add-to-existing')
  expect(readFileSync(talos, 'utf8')).toBe('#!/bin/sh\necho mine\n')
})
