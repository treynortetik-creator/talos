// Main's half of MCP sign-in (sdk-thread/mcp-signin.ts has the seat's rules). It keeps the sign-ins this run started (what a paste must
// match) and writes the bridge's list of the servers that need a sign-in (session/mcp-signin-needs.ts): at init, at each turn's end, each
// minute while Main runs, and after a signed start or complete. No sign-in address is read, held or written here: the page comes only
// from an owner's signed start. The run's flows and list go when the run ends.
import { join } from 'node:path'
import { realClock } from '../clock.ts'
import { removeFile } from '../fsutil.ts'
import { MCP_SIGNIN_NEEDS_FILE } from '../mcp-signin-files.ts'
import { MCP_SIGN_IN, MCP_SIGN_IN_CALL_MS, type McpSignInFlow } from '../sdk-thread/mcp-signin.ts'
import type { SdkQuery } from '../sdk-thread/port.ts'
import { bounded } from '../sdk-thread/runner-util.ts'
import { needsOf, unsettledOf, writeMcpNeeds } from '../session/mcp-signin-needs.ts'
import { McpClientSecrets } from './main-mcp-client-secret.ts'

/** How often the host looks again at which servers need a sign-in. */
export const MCP_NEEDS_REFRESH_MS = 60_000

type Audit = (event: string, fields?: Record<string, string>) => void

export class MainMcpSignIn {
  /** The sign-ins this run started, by server (what a paste must match); gone when the run ends. */
  private readonly flows = new Map<string, McpSignInFlow>()
  private needsAt = 0

  constructor(
    private readonly d: {
      home: () => string
      epoch: () => string
      wallMs: () => number
      audit: Audit
      /** The query the host runs now: a status read for an older one is not written. */
      current: () => SdkQuery | null
    },
  ) {
    this.secrets = new McpClientSecrets({ home: d.home, audit: d.audit })
  }

  /** The client secrets the owner typed for added tools, handed to Claude's own store. */
  private readonly secrets: McpClientSecrets

  /** What this run's Claude was started with: a secret goes to the store that same program reads. */
  launched(program: string | undefined, env: Record<string, string | undefined>) {
    this.secrets.launched(program, env)
  }

  /** The seat's sign-in seam. Only the bridge's request file reaches Main's seat (takeMainCommand), which the bridge writes for the owner's signed frame or typed command. */
  seat() {
    return {
      audit: this.d.audit,
      within: <T>(p: Promise<T>, ms?: number) => bounded(realClock, p, ms ?? MCP_SIGN_IN_CALL_MS),
      flows: this.flows,
      now: this.d.wallMs,
      giveSecret: (name: string) => this.secrets.give(name),
    }
  }

  /** A server still starting at init may need a sign-in only later, and one may be signed in elsewhere: look again at each turn's end. */
  onMessage(q: SdkQuery, msg: { type: string; subtype?: string }) {
    if ((msg.type === 'system' && msg.subtype === 'init') || msg.type === 'result') void this.publish(q)
  }

  /** Each minute while Main runs: one signed in elsewhere, or whose login ran out, follows. */
  tick(active: SdkQuery) {
    if (this.d.wallMs() - this.needsAt < MCP_NEEDS_REFRESH_MS) return
    this.needsAt = this.d.wallMs()
    void this.publish(active)
    void this.secrets.sweep()
  }

  /** A sign-in changes what needs one (a reconnect, or a server found already connected): the bridge's list follows. */
  after<T>(q: SdkQuery, text: string, answer: Promise<T>): Promise<T> {
    if (!new RegExp(`^\\s*/mcp\\s+(${MCP_SIGN_IN.startVerb}|${MCP_SIGN_IN.completeVerb})(\\s|$)`).test(text))
      return answer
    return answer.finally(() => void this.publish(q))
  }

  /** The run ended: its flows and its list go with it. */
  end() {
    this.flows.clear()
    this.secrets.launched(undefined, {})
    removeFile(join(this.d.home(), MCP_SIGNIN_NEEDS_FILE))
  }

  /** T3's reportMcpStartupFailures, for Main: the session's MCP status (2 s at most), each needs-auth server with its configured host. */
  private async publish(q: SdkQuery) {
    if (!q.mcpServerStatus) return
    let list: Awaited<ReturnType<NonNullable<SdkQuery['mcpServerStatus']>>>
    try {
      list = await bounded(realClock, q.mcpServerStatus(), 2000)
    } catch {
      return // not readable now: the next turn's end asks again
    }
    if (this.d.current() !== q) return
    try {
      const needs = { servers: needsOf(list), unsettled: unsettledOf(list) }
      writeMcpNeeds(this.d.home(), { epoch: this.d.epoch(), at: this.d.wallMs(), ...needs })
    } catch {
      this.d.audit('main_mcp_needs_failed')
    }
  }
}
