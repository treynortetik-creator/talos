// The Talos app's python (<home>/python) is write-denied but is not part of the preflight walk: that walk refuses any link and any folder
// with over 5000 entries, and a standard relocatable python has `bin/python3 -> python3.12` and thousands of stdlib files.
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OS_SANDBOX_DENY_WRITE, osSandboxPreflight } from '../src/guards/os-sandbox.ts'

const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'pypre')))
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('preflight with the app python in the home', () => {
  test('a python tree with a link and over 5200 files passes; python is still write-denied', () => {
    const home = join(root, 'home')
    mkdirSync(join(home, 'python', 'bin'), { recursive: true })
    writeFileSync(join(home, 'python', 'bin', 'python3.12'), '\x7fELF')
    symlinkSync('python3.12', join(home, 'python', 'bin', 'python3'))
    const lib = join(home, 'python', 'lib', 'python3.12')
    mkdirSync(lib, { recursive: true })
    for (let i = 0; i < 5200; i++) writeFileSync(join(lib, `m${i}.py`), '')
    expect(osSandboxPreflight(home)).toBeNull()
    expect(OS_SANDBOX_DENY_WRITE).toContain('python')
  })
  test('another protected name with a link is still refused (the walk itself is unchanged)', () => {
    const home = join(root, 'home2')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'elsewhere.json'), '{}')
    symlinkSync(join(home, 'elsewhere.json'), join(home, 'devices.json'))
    expect(osSandboxPreflight(home)).toMatch(/^devices\.json is a symbolic link/)
  })
})
