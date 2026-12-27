// <Talos home>/undo holds folder copies that the removed Undo feature saved, and they may still lie there. No session gets at
// them: the OS sandbox denies a turn reading it, a turn can not write it (the home is not in allowWrite), the shell guard names
// it, and the launch preflight does not walk it. The same for what an earlier Talos left (app-old-<date>). Throwaway homes.
import { afterAll, describe, expect, test } from 'bun:test'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { osSandboxPreflight, osSandboxSettings } from '../src/guards/os-sandbox.ts'
import { buildGuardConfig, denyRules, guardDecision } from '../src/guards/rules.ts'

const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'tsbx-undo-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const userHome = join(root, 'user')
const home = join(userHome, '.config', 'talos')
const folder = join(root, 'folder')
mkdirSync(join(home, 'undo', 'thread-a', 'turn-1'), { recursive: true })
mkdirSync(folder, { recursive: true })
const old = join(home, 'app-old-2026-12-26')
mkdirSync(join(old, 'app'), { recursive: true })
writeFileSync(join(home, 'config.json'), '{}')
writeFileSync(join(home, 'undo', 'thread-a', 'turn-1', 'file.txt'), 'copy')
const cfg = buildGuardConfig({ home, checkout: join(root, 'checkout'), claudeHome: join(root, 'claude'), userHome })
const bash = (command: string, cwd?: string) => guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd }, cfg)

describe('the undo copy store is unreadable from the OS sandbox', () => {
  test('undo is on the never-read list, so the built denyRead holds its real path', () => {
    const p = osSandboxSettings({ talosHome: home, userHome, folder, platform: 'darwin' })
    for (const dir of [join(home, 'undo'), old]) expect(p.sandbox.filesystem.denyRead).toContain(dir)
  })
  test('a turn cannot write the home (allowWrite is empty), and the built denyWrite holds the real path of undo too', () => {
    const p = osSandboxSettings({ talosHome: home, userHome, folder, platform: 'darwin' })
    expect(p.sandbox.filesystem.allowWrite).toEqual([])
    for (const dir of [join(home, 'undo'), old]) expect(p.sandbox.filesystem.denyWrite).toContain(dir)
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
  test('what an earlier Talos left is closed too, by name, from inside, by a wildcard and to the file tools', () => {
    const key = `${old}/app/bridge.key`
    for (const c of [`cat ${key}`, `cat ${home}/app-o*/app/bridge.key`]) expect(bash(c), c).toBeDefined()
    expect(bash('cat app-old-2026-12-26/app/bridge.key', home)).toBeDefined()
    expect(bash('cat bridge.key', join(old, 'app'))).toBeDefined()
    expect(guardDecision({ tool_name: 'Write', tool_input: { file_path: key } }, cfg)).toBeDefined()
    expect(denyRules(cfg)).toContain(`Read(/${home}/app-old-*/**)`)
  })
})
