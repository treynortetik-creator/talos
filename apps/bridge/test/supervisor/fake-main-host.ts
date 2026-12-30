import type { PtyDialogKey, PtyExit, PtyHost, PtyLaunch, PtySendResult } from '@talos-app/protocol'

const RULE = '─'.repeat(40)
const READY = ['Welcome back', RULE, '❯  ', RULE, '  ? for shortcuts']
const children: Array<ReturnType<typeof Bun.spawn>> = []
export function cleanFakeMainHosts() {
  for (const c of children.splice(0)) c.kill('SIGKILL')
}

/**
 * A real process leading its own group, as a tmux pane's agent does. It is `sleep` itself, never `sh -c 'sleep 300'`: dash forks
 * that sleep instead of exec'ing it, and a sleep forked as the group's SIGTERM lands can miss it and hold the group open until the
 * SIGKILL deadline, which no test without a clock step reaches.
 */
export function agentProcess(): number {
  const c = Bun.spawn(['sleep', '300'], { detached: true } as never)
  children.push(c)
  return c.pid
}

export class FakeHost implements PtyHost {
  readonly kind = 'tmux' as const
  launches: Array<{ how: 'start' | 'restart'; launch: PtyLaunch }> = []
  markers: Record<string, string> = {}
  pid: number | null = null

  private async run(how: 'start' | 'restart', launch: PtyLaunch): Promise<number> {
    this.launches.push({ how, launch })
    this.pid = agentProcess()
    return this.pid
  }
  start(l: PtyLaunch) {
    return this.run('start', l)
  }
  restart(l: PtyLaunch) {
    return this.run('restart', l)
  }
  async attachIfRunning() {
    return null
  }
  async send(): Promise<PtySendResult> {
    return 'sent'
  }
  async sendDialogKey(_k: PtyDialogKey): Promise<PtySendResult> {
    return 'sent'
  }
  async visibleRows() {
    return READY
  }
  async lastOutputAt() {
    return null
  }
  async clientActivities() {
    return []
  }
  async terminate() {}
  async close() {}
  detach() {}
  childPid() {
    return this.pid
  }
  onExit(_cb: (e: PtyExit) => void) {}
  async setMarker(name: string, v: string) {
    this.markers[name] = v
  }
  async marker(name: string) {
    return this.markers[name] ?? null
  }
}
