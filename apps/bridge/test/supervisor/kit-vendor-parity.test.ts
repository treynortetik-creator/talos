// The bridge's kitVendor() (worker-hook.ts) and kit/scripts/plugin-release.py vendor_default() must name the same folder, or ensure builds
// a release where the bridge never looks. Every case asks the real python script (`paths`) and the real function, with temp paths only.
import { describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { kitVendor } from '../../src/supervisor/worker-hook.ts'

const script = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  'kit',
  'scripts',
  'plugin-release.py',
)

function pythonVendor(env: Record<string, string>): string {
  const r = spawnSync('python3', ['-I', script, 'paths'], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
    encoding: 'utf8',
  })
  expect(r.status).toBe(0)
  return /^vendor=(.*)$/m.exec(r.stdout)?.[1] ?? ''
}

describe('kit vendor folder: python and bridge agree', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'kit-vendor-parity-')))
  const home = join(base, 'home')
  const cases: Array<[string, Record<string, string>]> = [
    ['nothing set: ~/.local/share/talos/kit', {}],
    ['XDG_DATA_HOME', { XDG_DATA_HOME: join(base, 'xdg') }],
    ['an empty XDG_DATA_HOME is unset', { XDG_DATA_HOME: '' }],
    ['TALOS_VENDOR_DIR', { TALOS_VENDOR_DIR: join(base, 'vd') }],
    ['TALOS_VENDOR_DIR beats XDG_DATA_HOME', { TALOS_VENDOR_DIR: join(base, 'vd'), XDG_DATA_HOME: join(base, 'xdg') }],
    ['TALOS_KIT_HOME', { TALOS_KIT_HOME: join(base, 'kh') }],
    [
      'TALOS_KIT_HOME beats all',
      { TALOS_KIT_HOME: join(base, 'kh'), TALOS_VENDOR_DIR: join(base, 'vd'), XDG_DATA_HOME: join(base, 'xdg') },
    ],
  ]
  for (const [name, env] of cases) {
    it(name, () => {
      const e = { HOME: home, ...env }
      expect(kitVendor(e, home)).toBe(pythonVendor(e))
    })
  }
  it('cleans up', () => rmSync(base, { recursive: true, force: true }))
})
