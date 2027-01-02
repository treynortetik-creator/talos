// One line to the bridge's hub socket, as a hook writes it, and the first line that comes back (null when the socket closes without one).
import { createConnection } from 'node:net'
import { join } from 'node:path'

/** `sockets` is the test's own list: what it destroys after each test. */
export function rawCaller<Answer>(sockets: { destroy(): void }[]) {
  return (home: string, line: Record<string, unknown> | string) => {
    const sock = createConnection(join(home, 'run', 'hub.sock'))
    sockets.push(sock)
    sock.setEncoding('utf8')
    let buf = ''
    let settle: (a: Answer | null) => void = () => {}
    const result = new Promise<Answer | null>((r) => {
      settle = r
    })
    sock.on('data', (d: string) => {
      buf += d
      const nl = buf.indexOf('\n')
      if (nl >= 0) settle(JSON.parse(buf.slice(0, nl)) as Answer)
    })
    sock.on('close', () => settle(null))
    sock.on('error', () => settle(null))
    sock.on('connect', () => sock.write(`${typeof line === 'string' ? line : JSON.stringify(line)}\n`))
    return { result, close: () => sock.destroy() }
  }
}
