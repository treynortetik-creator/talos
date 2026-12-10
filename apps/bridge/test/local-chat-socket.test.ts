import { expect, it } from 'bun:test'
import { lstatSync, mkdtempSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startLocalChat } from '../src/local-chat.ts'

const tcpOpen = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = connect({ host: '127.0.0.1', port })
    s.once('connect', () => {
      s.destroy()
      resolve(true)
    })
    s.once('error', () => resolve(false))
  })

it('the no-relay chat listens on its Unix socket only, even with PORT set', async () => {
  const home = mkdtempSync(join(tmpdir(), 'talos-chat-'))
  const before = process.env.PORT
  process.env.PORT = '8123'
  const ctx = { paths: { hubDir: join(home, 'run') }, closing: false } as never
  const chat = await startLocalChat(ctx, {} as never)
  try {
    expect(chat).toBeDefined()
    const sock = join(home, 'run', 'chat.sock')
    expect(lstatSync(sock).isSocket()).toBe(true)
    expect(lstatSync(sock).mode & 0o777).toBe(0o600)
    // served over the socket (no token: refused, which proves a server answers there)
    const res = await fetch('http://localhost/', { unix: sock } as never)
    expect(res.status).toBe(403)
    expect(await tcpOpen(8123)).toBe(false)
  } finally {
    chat?.close()
    if (before === undefined) delete process.env.PORT
    else process.env.PORT = before
    rmSync(home, { recursive: true, force: true })
  }
})
