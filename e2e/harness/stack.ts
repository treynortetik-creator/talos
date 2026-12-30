// Helpers the sandbox scripts share (e2e/sandbox): a free port, a wait, the bridge CLI. The whole-product stack that
// the browser-lane specs started here (startStack) went with those specs, 2026-12-11.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { bridgeChildEnv } from '@talos-app/testkit'
import { BRIDGE_CLI, BRIDGE_DIR } from './paths.ts'
import { reservePort } from './port.ts'

/** A port free right now, and free for anyone: for a CHILD process's relay only. In-process, hold it with reservePort (port.ts). */
export async function freePort(): Promise<number> {
  const held = await reservePort()
  await held.release()
  return held.port
}

export async function waitUntil(fn: () => boolean | Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms
  for (;;) {
    if (await fn()) return
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 40))
  }
}

const shQuote = (a: string) => `'${a.replaceAll("'", `'\\''`)}'`

/**
 * The command wrapped so it runs on a real pty. `enroll`, `devices` and the other owner-only commands refuse unless stdin
 * and stdout are a terminal, and there is deliberately no switch that turns that check off. `script` is on every Mac and
 * every Linux CI image; macOS spells it `script -q /dev/null cmd args`, Linux `script -qec 'cmd args' /dev/null` (-e passes
 * the child's exit code on). Output comes back with \r\n line ends and the typed input echoed, as a terminal shows it, and
 * stderr is mixed into it.
 *
 * Node hands a child a socket for stdin, and macOS `script` refuses a socket (tcgetattr: Operation not supported), so on a
 * Mac the input goes through `cat` first, which gives `script` an ordinary pipe; the Cli closes our end when the child
 * exits. Linux `script` takes the socket, and must: it does not exit when the child does until its stdin reaches end of
 * file, so behind `cat` (which only ends once the Cli sees the exit) every command would hang until it was killed.
 */
export function onPty(argv: string[]): [string, string[]] {
  if (process.platform !== 'darwin') return ['script', ['-qec', argv.map(shQuote).join(' '), '/dev/null']]
  return ['/bin/bash', ['-c', 'exec script "$@" < <(exec cat)', 'bash', '-q', '/dev/null', ...argv]]
}

/** A running `talos-app` CLI command with its output captured and stdin open. */
export class Cli {
  out = ''
  err = ''
  exit: number | null = null
  trace: string[] = []
  private t0 = Date.now()
  private child: ChildProcessWithoutNullStreams
  private home: string
  constructor(home: string, args: string[], extraEnv: Record<string, string> = {}) {
    this.home = home
    const argv = ['bun', 'run', BRIDGE_CLI, ...args]
    const childEnv = bridgeChildEnv(argv, { TALOS_APP_HOME: home, ...extraEnv })
    const [cmd, cmdArgs] = onPty(argv)
    this.child = spawn(cmd, cmdArgs, {
      cwd: BRIDGE_DIR,
      env: childEnv.env,
    })
    this.child.on('close', () => {
      childEnv.cleanup()
    })
    this.child.stdout.on('data', (d) => {
      this.out += d.toString()
      this.trace.push(`${Date.now() - this.t0}ms out ${JSON.stringify(d.toString())}`)
    })
    this.child.stderr.on('data', (d) => {
      this.err += d.toString()
    })
    this.child.on('exit', (code) => {
      this.exit = code ?? -1
      this.child.stdin.destroy() // lets the `cat` in front of the pty finish
    })
  }
  private pendingFiles(): string {
    try {
      return readdirSync(join(this.home, 'enroll-pending')).join(',')
    } catch {
      return '(none)'
    }
  }
  write(line: string): void {
    this.child.stdin.write(line)
  }
  async waitFor(re: RegExp, ms = 30_000): Promise<RegExpMatchArray> {
    let m: RegExpMatchArray | null = null
    await waitUntil(
      () => {
        m = this.out.match(re)
        return m !== null
      },
      `CLI output ${re} (saw: ${JSON.stringify(this.out.slice(-300))} ${this.err.slice(-200)} trace: ${this.trace.join(' | ')} exit=${this.exit} pending=${this.pendingFiles()})`,
      ms,
    )
    return m as unknown as RegExpMatchArray
  }
  async done(ms = 15_000): Promise<number> {
    await waitUntil(() => this.exit !== null, 'CLI exit', ms)
    return this.exit as number
  }
  kill(): void {
    this.child.kill()
  }
}
