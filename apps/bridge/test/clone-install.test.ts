// The recorded clone is installed with pnpm's copy import method, and the doctor says so when its node_modules files are hard links.
import { afterEach, describe, expect, test } from 'bun:test'
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  COPY_IMPORT_FLAG,
  cloneFixCommand,
  cloneHasSharedFile,
  cloneInstallArgv,
  cloneInstallWords,
  cloneLinksCheck,
  cloneLinksDoctorRow,
} from '../src/clone-install.ts'
import { say } from '../src/owner-words.ts'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** A clone whose bridge has one dependency per name in `pkgs`, installed the pnpm way: real files in .pnpm, a symlink in node_modules. */
function fakeClone(pkgs: Record<string, { files: number; linked: boolean }>, layout: 'pnpm' | 'bun' = 'pnpm') {
  const root = mkdtempSync(join(tmpdir(), 'talos-clone-links-'))
  made.push(root)
  const bridge = join(root, 'apps', 'bridge')
  mkdirSync(join(bridge, 'node_modules'), { recursive: true })
  writeFileSync(
    join(bridge, 'package.json'),
    JSON.stringify({ dependencies: Object.fromEntries(Object.keys(pkgs).map((k) => [k, '1.0.0'])) }),
  )
  const store = join(root, 'store')
  mkdirSync(store)
  for (const [name, p] of Object.entries(pkgs)) {
    const real =
      layout === 'pnpm'
        ? join(root, 'node_modules', '.pnpm', `${name}@1.0.0`, 'node_modules', name)
        : join(root, 'node_modules', name)
    mkdirSync(real, { recursive: true })
    if (layout === 'pnpm') symlinkSync(real, join(bridge, 'node_modules', name))
    for (let i = 0; i < p.files; i++) {
      const file = join(real, `f${i}.cjs`)
      writeFileSync(file, `module.exports = ${i}\n`)
      // the store's name for the same file: what pnpm's default import leaves behind
      if (p.linked) linkSync(file, join(store, `${name}-${i}.cjs`))
    }
  }
  return { root, bridge }
}

describe('the install command for the recorded clone', () => {
  test('is a frozen-lockfile pnpm install that copies files instead of linking them', () => {
    expect(cloneInstallArgv()).toEqual(['pnpm', 'install', '--frozen-lockfile', '--config.package-import-method=copy'])
    expect(COPY_IMPORT_FLAG).toBe('--config.package-import-method=copy')
    expect(cloneInstallWords()).toBe('pnpm install --frozen-lockfile --config.package-import-method=copy')
  })
  test('a clone that still has linked files is reinstalled with --force, once: the copy setting alone leaves them linked', () => {
    const linked = fakeClone({ zod: { files: 3, linked: true } })
    expect(cloneInstallArgv(linked.bridge)).toEqual([
      'pnpm',
      'install',
      '--force',
      '--frozen-lockfile',
      '--config.package-import-method=copy',
    ])
    const copied = fakeClone({ zod: { files: 3, linked: false } })
    expect(cloneInstallArgv(copied.bridge)).toEqual([
      'pnpm',
      'install',
      '--frozen-lockfile',
      '--config.package-import-method=copy',
    ])
    expect(cloneInstallWords(linked.bridge)).toBe(
      'pnpm install --force --frozen-lockfile --config.package-import-method=copy',
    )
  })
  test('the fix the doctor names forces a reinstall with the same method; a bun-installed clone is told the bun command', () => {
    expect(cloneFixCommand()).toContain('--force')
    expect(cloneFixCommand()).toContain(COPY_IMPORT_FLAG)
    const bun = fakeClone({ zod: { files: 1, linked: true } }, 'bun')
    expect(cloneFixCommand(bun.bridge)).toBe(
      'bun install --force --frozen-lockfile --ignore-scripts --backend=copyfile',
    )
  })
})

describe('doctor: node_modules links', () => {
  test('hard-linked package files are flagged, with the fix command and the clone folder', () => {
    const { bridge, root } = fakeClone({ zod: { files: 3, linked: true } })
    const row = cloneLinksCheck(bridge)
    expect(row?.level).toBe('warn')
    expect(row?.name).toBe('node_modules links')
    expect(row?.detail).toBe(
      `Some of Talos's code files are shared with other projects on this ${say({ mac: 'Mac', linux: 'computer' })}. A thread working in one of them could change a shared file, and Talos would then run that change outside the lock. To fix it, run this in ${root}: ${cloneFixCommand(bridge)}`,
    )
    expect(row?.detail).toContain(cloneFixCommand(bridge))
    expect(row?.detail).toContain(root)
  })
  test('copied package files are fine', () => {
    const { bridge } = fakeClone({ zod: { files: 3, linked: false } })
    const row = cloneLinksCheck(bridge)
    expect(row?.level).toBe('ok')
    expect(row?.detail).toContain('3 package files checked')
  })
  test('one linked package among many copied ones is found, however many files come before it', () => {
    // the review's case: a plain install after a copied one relinks one package; a sample of the first files would miss it
    const { bridge } = fakeClone({ aaa: { files: 900, linked: false }, zod: { files: 2, linked: true } })
    expect(cloneHasSharedFile(bridge)).toBe(true)
    expect(cloneLinksCheck(bridge)?.level).toBe('warn')
  })
  test('a workspace package linked into the clone itself is not followed (its files are the clone, not a store)', () => {
    const { bridge, root } = fakeClone({ zod: { files: 1, linked: false } })
    const pkg = join(root, 'packages', 'proto')
    mkdirSync(pkg, { recursive: true })
    writeFileSync(join(pkg, 'a.ts'), 'x')
    linkSync(join(pkg, 'a.ts'), join(root, 'a-second-name.ts'))
    symlinkSync(pkg, join(bridge, 'node_modules', 'proto'))
    expect(cloneHasSharedFile(bridge)).toBe(false)
    expect(cloneLinksCheck(bridge)?.level).toBe('ok')
  })
  test('no node_modules: no row', () => {
    const root = mkdtempSync(join(tmpdir(), 'talos-clone-links-'))
    made.push(root)
    mkdirSync(join(root, 'apps', 'bridge'), { recursive: true })
    expect(cloneLinksCheck(join(root, 'apps', 'bridge'))).toBeNull()
  })
  test('the doctor shows the row only with the extra lock on', () => {
    const { bridge } = fakeClone({ zod: { files: 1, linked: true } })
    expect(cloneLinksDoctorRow(false, bridge)).toBeNull()
    expect(cloneLinksDoctorRow(true, bridge)?.level).toBe('warn')
  })
})
