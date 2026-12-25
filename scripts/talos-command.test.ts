// The `talos` command (docs/SETUP.md "Upgrading": talos update, rollback, restore): kit/install.sh puts a two-line wrapper in
// ~/.local/bin that runs the active release's updater.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { mac, REPO, type Sandbox, sandbox } from './root-install-harness.ts'

// a new agent's search downloads a venv and a model: not in tests
const KIT_ENV = { TALOS_INSTALL_MEMSEARCH_DEFAULT: 'off', TALOS_FORCE_ARCH: 'arm64' }

function sh(sb: Sandbox, argv: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
  const r = spawnSync(argv[0] as string, argv.slice(1), {
    encoding: 'utf8',
    cwd: opts.cwd ?? REPO,
    input: '',
    env: { PATH: sb.bin, HOME: sb.home, GIT_CONFIG_GLOBAL: '/dev/null', ...mac, ...KIT_ENV, ...opts.env },
  })
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout }
}

it("the kit writes `talos`, which runs the active release's updater; one of your own is left alone; without ~/.local/bin it prints the path", () => {
  const sb = sandbox()
  const talos = join(sb.home, '.local', 'bin', 'talos')
  const install = (...args: string[]) => {
    const r = sh(sb, ['bash', join(REPO, 'kit/install.sh'), '--agent-dir', sb.agent, '--no-chronos', ...args])
    expect(r.code, r.out).toBe(0)
    return r.out
  }
  expect(install()).toMatch(
    /no ~\/\.local\/bin, so no `talos` command was added\. Run the kit's updater as ".*\/current\/talos-kit\/bin\/talos-update"/,
  )
  expect(existsSync(talos)).toBe(false)
  mkdirSync(join(sb.home, '.local', 'bin'), { recursive: true })
  writeFileSync(talos, '#!/bin/sh\necho mine\n')
  expect(install('--add-to-existing')).toContain("is not the kit's; left alone")
  expect(readFileSync(talos, 'utf8')).toBe('#!/bin/sh\necho mine\n')
  rmSync(talos)
  const out = install('--add-to-existing')
  expect(out).toContain(`wrote ${talos}`)
  expect(out).toContain('is not on your PATH yet') // the sandbox PATH does not have it
  const written = readFileSync(talos, 'utf8')
  const help = sh(sb, [talos, '--help'])
  expect(help.code, help.out).toBe(0)
  expect(help.out).toMatch(/update/)
  install('--add-to-existing')
  expect(readFileSync(talos, 'utf8')).toBe(written)
})
