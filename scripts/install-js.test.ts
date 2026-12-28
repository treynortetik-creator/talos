// install.sh's package install (scripts/install-js.sh): the clone's packages are copied, never hard-linked to the store, and a clone that
// still has a linked file is reinstalled with --force once. pnpm and bun are stand-ins that write down what they were asked.
import { spawnSync } from 'node:child_process'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const INSTALL_JS = resolve(__dirname, 'install-js.sh')
const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

function world(linked: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'talos-install-js-'))
  made.push(root)
  const repo = join(root, 'repo')
  const real = join(repo, 'node_modules', '.pnpm', 'zod@1.0.0', 'node_modules', 'zod')
  mkdirSync(real, { recursive: true })
  mkdirSync(join(repo, 'apps', 'bridge', 'node_modules'), { recursive: true })
  writeFileSync(join(real, 'index.cjs'), 'module.exports = 1\n')
  if (linked) linkSync(join(real, 'index.cjs'), join(root, 'store-copy.cjs'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const log = join(root, 'calls.log')
  for (const tool of ['pnpm', 'bun']) {
    writeFileSync(join(bin, tool), `#!/bin/sh\necho "${tool} $*" >> "${log}"\n`)
    chmodSync(join(bin, tool), 0o755)
  }
  return { repo, bin, log }
}

function install(w: ReturnType<typeof world>, env: Record<string, string> = {}) {
  const r = spawnSync(
    'bash',
    ['-c', `REPO="$1"; . "$2"; js_install; echo "words: $JS_INSTALL_WORDS"`, 'x', w.repo, INSTALL_JS],
    {
      env: { ...process.env, PATH: `${w.bin}:${process.env.PATH}`, ...env },
      encoding: 'utf8',
    },
  )
  return { code: r.status, out: r.stdout, calls: readFileSync(w.log, 'utf8').trim() }
}

describe('install.sh installs the clone packages as copies', () => {
  it('pnpm: the copy setting, and no --force when every file is already its own', () => {
    const r = install(world(false))
    expect(r.code, r.out).toBe(0)
    expect(r.calls).toBe(
      'pnpm install --frozen-lockfile --config.package-import-method=copy --config.confirm-modules-purge=false',
    )
    expect(r.out).toContain('words: pnpm install --frozen-lockfile --config.package-import-method=copy')
  })
  it('pnpm: a clone that still has a linked file is reinstalled with --force once', () => {
    const r = install(world(true))
    expect(r.calls).toBe(
      'pnpm install --frozen-lockfile --force --config.package-import-method=copy --config.confirm-modules-purge=false',
    )
    expect(r.out).toContain('words: pnpm install --frozen-lockfile --force --config.package-import-method=copy')
  })
  it('bun on Linux copies files (it links them by default there); on a Mac it clones, and no backend is named', () => {
    const linux = install(world(false), { TALOS_JS_RUNTIME: 'bun', TALOS_INSTALL_OS: 'Linux' })
    expect(linux.calls).toBe('bun install --frozen-lockfile --ignore-scripts --backend=copyfile')
    const mac = install(world(false), { TALOS_JS_RUNTIME: 'bun', TALOS_INSTALL_OS: 'Darwin' })
    expect(mac.calls).toBe('bun install --frozen-lockfile --ignore-scripts --filter=@talos-app/bridge --omit=dev')
    const linked = install(world(true), { TALOS_JS_RUNTIME: 'bun', TALOS_INSTALL_OS: 'Linux' })
    expect(linked.calls).toBe('bun install --force --frozen-lockfile --ignore-scripts --backend=copyfile')
  })
})
