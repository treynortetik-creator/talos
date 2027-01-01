// One request line written straight onto the hub's socket, and the first line it answers.
import { createConnection } from 'node:net'
import { join } from 'node:path'

export type Answer = Record<string, unknown> & { t: string; id: string; decision: string }

/** `socks`: what the test file's afterEach destroys. */
export const hubCaller = (socks: { destroy(): void }[]) =>
  function rawCall(home: string, line: Record<string, unknown>) {
    const sock = createConnection(join(home, 'run', 'hub.sock'))
    socks.push(sock)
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
    sock.on('connect', () => sock.write(`${JSON.stringify(line)}\n`))
    return {
      result,
      close: () => sock.destroy(),
      write: (l: Record<string, unknown>) => sock.write(`${JSON.stringify(l)}\n`),
    }
  }
