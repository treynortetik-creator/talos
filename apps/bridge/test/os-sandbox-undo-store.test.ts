// <Talos home>/undo holds folder copies that the removed Undo feature saved, and they may still lie there. No session gets at
// them: the OS sandbox denies a turn reading it, a turn can not write it (the home is not in allowWrite), the shell guard names
// it, and the launch preflight does not walk it. Throwaway homes.
import { afterAll, describe, expect, test } from 'bun:test'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  OS_SANDBOX_DENY_READ,
  OS_SANDBOX_DENY_WRITE,
  osSandboxPreflight,
  osSandboxSettings,
} from '../src/guards/os-sandbox.ts'
import { buildGuardConfig, guardDecision, HOME_NEVER, HOME_WRITE_DENIED } from '../src/guards/rules.ts'

const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'tsbx-undo-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const userHome = join(root, 'user')
const home = join(userHome, '.config', 'talos')
const folder = join(root, 'folder')
mkdirSync(join(home, 'undo', 'thread-a', 'turn-1'), { recursive: true })
mkdirSync(folder, { recursive: true })
writeFileSync(join(home, 'config.json'), '{}')
writeFileSync(join(home, 'undo', 'thread-a', 'turn-1', 'file.txt'), 'copy')
const cfg = buildGuardConfig({ home, checkout: join(root, 'checkout'), claudeHome: join(root, 'claude'), userHome })
const bash = (command: string, cwd?: string) => guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd }, cfg)

describe('the undo copy store is unreadable from the OS sandbox', () => {
  test('undo is on the never-read list, so the built denyRead holds its real path', () => {
    expect(HOME_NEVER).toContain('undo')
    expect(OS_SANDBOX_DENY_READ).toContain('undo')
    const p = osSandboxSettings({ talosHome: home, userHome, folder, platform: 'darwin' })
    expect(p.sandbox.filesystem.denyRead).toContain(join(realpathSync(home), 'undo'))
  })
  test('a turn cannot write the home (allowWrite is empty), and the built denyWrite holds the real path of undo too', () => {
    const p = osSandboxSettings({ talosHome: home, userHome, folder, platform: 'darwin' })
    expect(p.sandbox.filesystem.allowWrite).toEqual([])
    expect(HOME_WRITE_DENIED).toContain('undo')
    expect(OS_SANDBOX_DENY_WRITE).toContain('undo')
    expect(p.sandbox.filesystem.denyWrite).toContain(join(realpathSync(home), 'undo'))
  })
  test('the preflight does not walk the store: a hard link inside a copy point does not block a launch, though undo is write-denied', () => {
    writeFileSync(join(root, 'outside.txt'), 'x')
    linkSync(join(root, 'outside.txt'), join(home, 'undo', 'thread-a', 'turn-1', 'linked'))
    expect(osSandboxPreflight(home)).toBeNull()
  })
})

describe('the shell guard refuses the undo store', () => {
  test('naming a file or the folder is refused', () => {
    for (const c of [`cat ${home}/undo/thread-a/turn-1/file.txt`, `ls ${home}/undo`, 'cat "$TALOS_APP_HOME/undo/x"'])
      expect(bash(c), c).toBeDefined()
  })
  test('a bare glob in the home that reaches it is refused', () => {
    expect(bash('rm un*', home)).toBeDefined()
  })
})
