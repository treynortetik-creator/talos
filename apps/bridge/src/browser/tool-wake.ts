// A browser call holds a connection to the hub socket (hub/server.ts) until its final tab check. It says whose call it is (a thread
// id, or nothing for Main); the only answer is one line once the keeper has verified Chrome. No addresses, commands or page data pass
// here, and the name is not proven: all it can do is start this browser and keep it up while the connection stays open.
import { createConnection, type Socket } from 'node:net'
import { dirname, join } from 'node:path'
import type { BridgeContext } from '../context.ts'
import type { Conn } from '../hub/conn.ts'

const UP = `${JSON.stringify({ t: 'browser_up' })}\n`

/** The hub's half: one line per connection. Closed without an answer when there is no browser to use. */
export async function onBrowserUse(ctx: Pick<BridgeContext, 'browser'>, c: Conn, raw: unknown): Promise<void> {
  if (c.perm || c.thread || c.cli) return
  c.cli = true
  const { thread } = raw as { thread?: unknown }
  if (typeof thread !== 'string' || thread.length > 64) return void c.sock.destroy()
  const release = await ctx.browser?.acquire(thread).catch(() => null)
  if (!release) return void c.sock.destroy()
  if (c.sock.destroyed) return release()
  c.sock.once('close', release)
  c.sock.write(UP)
}

/** The hub socket of the bridge whose browser folder this is (tool.ts puts it beside the bridge's own folder). */
export const hubSockBeside = (browserDir: string) => join(dirname(browserDir), 'app', 'run', 'hub.sock')

/** Only an allowed tool call asks for Chrome. Starting the tool server and listing its tools cost no browser. */
export function wakeForTool(hubSock: string, thread = ''): Promise<Socket | null> {
  return new Promise((resolve) => {
    const socket = createConnection(hubSock)
    socket.write(`${JSON.stringify({ t: 'browser_use', thread })}\n`)
    socket.setTimeout(45_000, () => socket.destroy())
    socket.on('error', () => socket.destroy())
    socket.once('close', () => resolve(null))
    socket.once('data', (data) => {
      socket.setTimeout(0)
      if (data.toString() === UP) resolve(socket)
      else socket.destroy()
    })
  })
}
