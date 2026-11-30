// A made-up Mac app for the shell tier: a REAL Unix socket server at <dir>/run/shell.sock (what the app listens on, contract:
// ~/Talos-shared/specs/rterm-shell-contract.md), speaking the contract's lines. It records every line the bridge sends, byte for
// byte, and sends whatever the test says, including lines no honest app would send. It checks nothing itself: a test that needs the
// app's own verification (the osig) does it on `received`. It stands in for the Swift RemoteShellHost, which is another build.
import { mkdirSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { testTempDir } from '../temp-dirs.ts'

export type AppLine = Record<string, unknown> & { op: string }

export class FakeShellApp {
  readonly home: string
  readonly sockPath: string
  /** Every line a bridge sent, parsed, with the raw text beside it (the exact bytes). */
  received: AppLine[] = []
  rawLines: string[] = []
  conns: Socket[] = []
  /** Connections that ended (by either side). */
  ended = 0
  private server: Server
  private buf = ''

  private constructor(home?: string) {
    this.home = home ?? testTempDir('sh-')
    mkdirSync(join(this.home, 'run'), { recursive: true, mode: 0o700 })
    this.sockPath = join(this.home, 'run', 'shell.sock')
    this.server = createServer((c) => {
      this.conns.push(c)
      c.setEncoding('utf8')
      c.on('data', (d: string) => {
        this.buf += d
        let nl = this.buf.indexOf('\n')
        while (nl >= 0) {
          const line = this.buf.slice(0, nl)
          this.buf = this.buf.slice(nl + 1)
          this.rawLines.push(line)
          try {
            this.received.push(JSON.parse(line))
          } catch {
            this.received.push({ op: '__unparsed__', line })
          }
          nl = this.buf.indexOf('\n')
        }
      })
      c.on('close', () => void this.ended++)
      c.on('error', () => {})
    })
  }

  /** `home`: the bridge's own TALOS_APP_HOME (the socket goes at run/shell.sock under it); none: a folder of its own. */
  static async start(home?: string): Promise<FakeShellApp> {
    const app = new FakeShellApp(home)
    await new Promise<void>((resolve, reject) => {
      app.server.once('error', reject)
      app.server.listen(app.sockPath, () => resolve())
    })
    return app
  }

  get conn(): Socket {
    const c = this.conns.at(-1)
    if (!c) throw new Error('no connection yet')
    return c
  }
  ops(): string[] {
    return this.received.map((l) => l.op)
  }
  /** One line to the bridge: an object is sent as JSON, a string as it is. */
  send(line: Record<string, unknown> | string): void {
    this.conn.write(`${typeof line === 'string' ? line : JSON.stringify(line)}\n`)
  }
  /** Bytes with no newline added (a line cut in two, an overlong line). */
  sendRaw(data: string | Buffer): void {
    this.conn.write(data)
  }
  /** The app hangs up, with no `closed`. */
  hangUp(): void {
    this.conn.end()
  }
  async stop(): Promise<void> {
    for (const c of this.conns) c.destroy()
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
  }
}

export const b64 = (s: string | Uint8Array): string => Buffer.from(s).toString('base64url')

/** The `opened` line an app sends once its own checks passed and the shell started. */
export const openedLine = (
  termId: string,
  o: { cols?: number; rows?: number; idle_s?: number; max_s?: number } = {},
) => ({
  op: 'opened',
  term_id: termId,
  cols: o.cols ?? 100,
  rows: o.rows ?? 30,
  idle_s: o.idle_s ?? 600,
  max_s: o.max_s ?? 3600,
})
