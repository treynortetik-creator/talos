// The recorded clone is installed with pnpm's copy import method, and the doctor says so when its node_modules files are hard links.
import { afterEach, expect, test } from 'bun:test'
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cloneInstallArgv, cloneLinksCheck } from '../src/clone-install.ts'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

test('only a clone sharing dependencies with the store needs a forced reinstall', () => {
  const root = mkdtempSync(join(tmpdir(), 'talos-clone-links-'))
  made.push(root)
  const bridge = join(root, 'apps', 'bridge')
  const pkg = join(bridge, 'node_modules', 'sample')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(bridge, 'package.json'), JSON.stringify({ dependencies: { sample: '1.0.0' } }))
  const file = join(pkg, 'index.js')
  writeFileSync(file, 'module.exports = 1')
  expect(cloneInstallArgv(bridge)).not.toContain('--force')
  linkSync(file, join(root, 'store-copy'))
  expect(cloneInstallArgv(bridge)).toEqual(expect.arrayContaining(['--force', '--config.package-import-method=copy']))
  expect(cloneLinksCheck(bridge)?.level).toBe('warn')
})
