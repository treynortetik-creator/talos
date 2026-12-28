// Stand-ins record which install runs and when a linked file forces a fresh copy.
import { spawnSync } from 'node:child_process'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const INSTALL_JS = resolve(__dirname, 'install-js.sh')
const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

function world(linked: boolean | 'fresh') {
  const root = mkdtempSync(join(tmpdir(), 'talos-install-js-'))
  made.push(root)
  const repo = join(root, 'repo')
  if (linked === 'fresh') {
    mkdirSync(join(repo, 'scripts'), { recursive: true })
    writeFileSync(join(repo, 'scripts/install-bridge.mjs'), '')
  } else {
    const dir = join(repo, 'node_modules', '.pnpm', 'zod@1.0.0', 'node_modules', 'zod')
    mkdirSync(dir, { recursive: true })
    mkdirSync(join(repo, 'apps', 'bridge', 'node_modules'), { recursive: true })
    writeFileSync(join(dir, 'index.cjs'), 'module.exports = 1\n')
    if (linked) linkSync(join(dir, 'index.cjs'), join(root, 'store-copy.cjs'))
  }
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const log = join(root, 'calls.log')
  for (const tool of ['pnpm', 'bun']) {
    const fail = '[ "$1:$FAIL_LOCK" != "--no-env-file:1" ]'
    writeFileSync(join(bin, tool), `#!/bin/sh\necho "${tool} $*" >> "${log}"\n${fail}\n`, { mode: 0o755 })
  }
  return { repo, bin, log }
}

function install(w: ReturnType<typeof world>, env: Record<string, string> = {}) {
  const script = 'REPO="$1"; . "$2"; js_install && echo "words: $JS_INSTALL_WORDS"'
  const r = spawnSync('bash', ['-c', script, 'x', w.repo, INSTALL_JS], {
    env: { ...process.env, PATH: `${w.bin}:${process.env.PATH}`, ...env },
    encoding: 'utf8',
  })
  return { code: r.status, out: r.stdout, calls: readFileSync(w.log, 'utf8').trim() }
}

describe('install.sh installs the clone packages as copies', () => {
  it.each([false, true])('pnpm copies files and forces a reinstall only for linked files (linked=%s)', (linked) => {
    const r = install(world(linked))
    const words = `pnpm install --frozen-lockfile${linked ? ' --force' : ''} --config.package-import-method=copy`
    expect(r.code, r.out).toBe(0)
    expect(r.calls).toBe(`${words} --config.confirm-modules-purge=false`)
    expect(r.out).toContain(`words: ${words}`)
  })
  const fallback = 'bun install --frozen-lockfile --ignore-scripts --filter=@talos-app/bridge --omit=dev'
  it('a new Mac tries the bridge lock and falls back on failure', () => {
    const env = { TALOS_JS_RUNTIME: 'bun', TALOS_INSTALL_OS: 'Darwin' }
    const first = 'bun --no-env-file scripts/install-bridge.mjs'
    expect(install(world('fresh'), env).calls).toBe(first)
    expect(install(world('fresh'), { ...env, FAIL_LOCK: '1' }).calls).toBe(`${first}\n${fallback}`)
  })
  it('bun on Linux copies files (it links them by default there); on a Mac it clones, and no backend is named', () => {
    const linux = install(world(false), { TALOS_JS_RUNTIME: 'bun', TALOS_INSTALL_OS: 'Linux' })
    expect(linux.calls).toBe('bun install --frozen-lockfile --ignore-scripts --backend=copyfile')
    const mac = install(world(false), { TALOS_JS_RUNTIME: 'bun', TALOS_INSTALL_OS: 'Darwin' })
    expect(mac.calls).toBe(fallback)
    const linked = install(world(true), { TALOS_JS_RUNTIME: 'bun', TALOS_INSTALL_OS: 'Linux' })
    expect(linked.calls).toBe('bun install --force --frozen-lockfile --ignore-scripts --backend=copyfile')
  })
})
