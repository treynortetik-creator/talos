// The remote terminal's shell tier leaves two names in the Talos home that a session must never touch: the Mac app's shell socket
// (run/shell.sock: the door to a login shell) and its record of the owner's signed opens already used (run/shell-seen.json: deleting
// it would let a captured open be used again). Both are unreadable and unwritable in the OS sandbox. The socket is a socket whenever
// the Mac app is open, so the launch preflight (which refuses anything but a regular file) does not look at it.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OS_SANDBOX_DENY_READ, OS_SANDBOX_DENY_WRITE, osSandboxPreflight } from '../src/guards/os-sandbox.ts'
import { HOME_NEVER } from '../src/guards/rules.ts'

let home = ''
let server: Server | null = null
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()))
  server = null
  if (home) rmSync(home, { recursive: true, force: true })
  home = ''
})

const fresh = () => {
  // a short path: a Unix socket's path has a length limit
  home = mkdtempSync(join(tmpdir(), 'tsh-'))
  mkdirSync(join(home, 'run'))
  return home
}

describe("the Mac app's shell files in the OS sandbox", () => {
  test('no session may read or write either: both are in the deny-read and the deny-write lists', () => {
    for (const name of [
      'run/shell.sock',
      'run/shell-seen.json',
      'run/chat-token',
      'run/chat-device.json',
      'run/chat.sock',
    ]) {
      expect(HOME_NEVER).toContain(name)
      expect(OS_SANDBOX_DENY_READ).toContain(name)
      expect(OS_SANDBOX_DENY_WRITE).toContain(name)
    }
  })

  test('a live shell socket (the Mac app open) does not stop a launch; neither does a missing one', async () => {
    const h = fresh()
    expect(osSandboxPreflight(h)).toBeNull() // the app is not open: no socket
    server = createServer()
    await new Promise<void>((r) => server?.listen(join(h, 'run', 'shell.sock'), () => r()))
    expect(osSandboxPreflight(h)).toBeNull()
  })

  test('the used-opens record is checked like the other protected files: a symbolic link there stops the launch', () => {
    const h = fresh()
    writeFileSync(join(h, 'run', 'shell-seen.json'), '[]')
    expect(osSandboxPreflight(h)).toBeNull()
    rmSync(join(h, 'run', 'shell-seen.json'))
    writeFileSync(join(h, 'elsewhere.json'), '[]')
    symlinkSync(join(h, 'elsewhere.json'), join(h, 'run', 'shell-seen.json'))
    expect(osSandboxPreflight(h)).toContain('run/shell-seen.json is a symbolic link')
  })
})
