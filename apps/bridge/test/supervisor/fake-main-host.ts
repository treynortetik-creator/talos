import type { PtyDialogKey, PtyExit, PtyHost, PtyLaunch, PtySendResult } from '@talos-app/protocol'
import type { PtyHostError } from '../../src/supervisor/tmux-host.ts'

const RULE = '─'.repeat(40)
export const READY = ['Welcome back', RULE, '❯  ', RULE, '  ? for shortcuts']
const children: Array<ReturnType<typeof Bun.spawn>> = []
export function cleanFakeMainHosts() {
  for (const c of children.splice(0)) c.kill('SIGKILL')
}

/**
 * A real process leading its own group, as a tmux pane's agent does; `ignoreTerm` makes it need the SIGKILL. The plain agent is
 * `sleep` itself, never `sh -c 'sleep 300'`: dash forks that sleep instead of exec'ing it, and a sleep forked as the group's
 * SIGTERM lands can miss it and hold the group open until the SIGKILL deadline, which no test without a clock step reaches.
 */
export function agentProcess(ignoreTerm = false): number {
  const c = Bun.spawn(ignoreTerm ? ['sh', '-c', 'trap "" TERM; exec sleep 300'] : ['sleep', '300'], {
    detached: true,
  } as never)
  children.push(c)
  return c.pid
}

export class FakeHost implements PtyHost {
  readonly kind = 'tmux' as const
  launches: Array<{ how: 'start' | 'restart'; launch: PtyLaunch }> = []
  rows: string[] | null = READY
  markers: Record<string, string> = {}
  closed = 0
  attached: number | null = null
  failNext: PtyHostError | null = null
  ignoreTerm = false
  private cb: ((e: PtyExit) => void) | undefined
  pid: number | null = null
  /** When set, the matching call waits until it opens (a slow tmux), to drive the races. */
  rowsGate: Promise<void> | null = null
  restartGate: Promise<void> | null = null
  markerGate: Promise<void> | null = null
  lastOut: number | null = null

  private async run(how: 'start' | 'restart', launch: PtyLaunch): Promise<number> {
    this.launches.push({ how, launch })
    if (this.failNext) {
      const e = this.failNext
      this.failNext = null
      throw e
    }
    if (how === 'restart' && this.restartGate) await this.restartGate
    this.pid = agentProcess(this.ignoreTerm)
    return this.pid
  }
  start(l: PtyLaunch) {
    return this.run('start', l)
  }
  restart(l: PtyLaunch) {
    return this.run('restart', l)
  }
  async attachIfRunning() {
    if (this.attached !== null) this.pid = this.attached
    return this.attached
  }
  async send(): Promise<PtySendResult> {
    return 'sent'
  }
  async sendDialogKey(_k: PtyDialogKey): Promise<PtySendResult> {
    return 'sent'
  }
  async visibleRows() {
    if (this.rowsGate) await this.rowsGate
    return this.rows
  }
  async lastOutputAt() {
    return this.lastOut
  }
  async clientActivities() {
    return []
  }
  async terminate() {}
  async close() {
    this.closed++
  }
  detach() {}
  childPid() {
    return this.pid
  }
  onExit(cb: (e: PtyExit) => void) {
    this.cb = cb
  }
  async setMarker(name: string, v: string) {
    if (this.markerGate) await this.markerGate
    this.markers[name] = v
  }
  async marker(name: string) {
    return this.markers[name] ?? null
  }
  /** The agent exits (the pane is dead) with what it left on screen. */
  exit(over: Partial<PtyExit> = {}) {
    this.cb?.({ pid: this.pid as number, code: 1, signal: null, hostLost: false, lastRows: [], ...over })
  }
}
