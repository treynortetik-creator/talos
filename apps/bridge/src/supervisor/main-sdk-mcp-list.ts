// Main's half of the Tools tab: the SDK's tool-server list (`mcpServerStatus()`) written to the file the bridge sends the app from
// (session.mcp_servers, session/main-mcp-servers.ts). Read at init, after each /mcp command, and now and then while Main runs.
// Apart from main-sdk-mcp.ts, which keeps only the servers that need a sign-in.
import { mcpServersFromSdk } from '@talos-app/protocol'
import { realClock } from '../clock.ts'
import { launchOffOf } from '../mcp-off.ts'
import { startingOf, withOffServers } from '../mcp-off-list.ts'
import type { SdkQuery } from '../sdk-thread/port.ts'
import { bounded } from '../sdk-thread/runner-util.ts'
import { writeMainMcpServers } from '../session/main-mcp-servers.ts'

export class MainMcpList {
  private readAt = 0
  private pending = false
  private reading = false
  private seenApplied = 0

  constructor(
    private readonly d: {
      home: () => string
      /** The live session's id: none, nothing is written. */
      session: () => string | undefined
      wallMs: () => number
      current: () => SdkQuery | null
      /** How many times a tool added from the app was set on the live session: a new one is read at once. */
      applied?: () => number
    },
  ) {}

  /** A server still starting is read again soon; a settled list only now and then (a sign-in done elsewhere changes it). */
  tick(active: SdkQuery) {
    const applied = this.d.applied?.() ?? 0
    if (applied !== this.seenApplied && !this.reading) {
      this.seenApplied = applied
      return void this.publish(active)
    }
    if (this.d.wallMs() - this.readAt > (this.pending ? 3_000 : 60_000)) void this.publish(active)
  }

  /** After a typed /mcp command (enable, disable, reconnect...): the list follows. */
  after<T>(active: SdkQuery, text: string, answer: Promise<T>): Promise<T> {
    return answer.finally(() => {
      if (/^\/mcp(\s|$)/.test(text.trim())) void this.publish(active)
    })
  }

  /** Never throws; one read at a time. */
  async publish(active: SdkQuery) {
    const session = this.d.session()
    if (this.reading || !active.mcpServerStatus || this.d.current() !== active || !session) return
    this.reading = true
    this.readAt = this.d.wallMs()
    try {
      const home = this.d.home()
      const launched = launchOffOf(active, home)
      const sdk = await bounded(realClock, active.mcpServerStatus(), 10_000)
      const servers = mcpServersFromSdk(withOffServers(sdk, home, startingOf(active), launched))
      if (this.d.current() !== active || this.d.session() !== session) return
      // only a server the SDK itself is still starting speeds the poll up: a row kept for one enabled later waits for a restart
      this.pending = sdk.some((x) => x.status === 'pending')
      writeMainMcpServers(this.d.home(), session, this.d.wallMs(), servers)
    } catch {
      // the next read tries again
    } finally {
      this.reading = false
    }
  }
}
