// The hub reads the pid at the other end of a connected unix socket from the kernel (hub/peer-pid.ts), never from what the caller says.
// A real child process connects; the pid read is the child's own.
import { afterEach, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { peerPidField, peerPidOf } from '../src/hub/peer-pid.ts'

let dir = ''
let server: Server | undefined
afterEach(() => {
  server?.close()
  server = undefined
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = ''
})

describe('peerPidOf', () => {
  test('is the pid of the process that connected, not this one', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pp-'))
    const path = join(dir, 's.sock')
    const seen = new Promise<Socket>((resolve) => {
      server = createServer((sock) => resolve(sock))
    })
    await new Promise<void>((r) => server?.listen(path, r))
    const child = spawn(
      process.execPath,
      ['-e', `require('node:net').connect(${JSON.stringify(path)}); setTimeout(() => process.exit(0), 5000)`],
      { stdio: 'ignore' },
    )
    try {
      const sock = await seen
      const pid = peerPidOf(sock)
      expect(pid).toBe(child.pid as number)
      expect(pid).not.toBe(process.pid)
      expect(peerPidField(sock)).toEqual({ peer_pid: child.pid as number })
      sock.destroy()
    } finally {
      child.kill()
    }
  })

  test('a socket with no descriptor reads as unknown, never a guess', () => {
    expect(peerPidOf({} as Socket)).toBeUndefined()
    expect(peerPidOf({ _handle: { fd: -1 } } as unknown as Socket)).toBeUndefined()
    expect(peerPidField({} as Socket)).toEqual({})
  })
})
