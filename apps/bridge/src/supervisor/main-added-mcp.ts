// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts (claudeMcpQueryOverrides, the setMcpServers call after initializationResult), commit 9abb7287 (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
// The tools the owner added from the app (src/mcp-added/) on SDK Main: sent through `setMcpServers()` once the query is initialised, and
// again whenever the list changes, so an add or a remove needs no restart. They are NOT in the start options: the SDK writes those into
// the command line (`--mcp-config <json>`), where a header or env value would show in `ps`. Main stays non-strict (it also loads Claude's
// own servers); Talos's own talos-app server is always in the set, and an added tool can never take its name.
// With the extra lock on (or an explicit --mcp-config file) Main's servers are a hardened file written at launch (guards/os-sandbox-mcp.ts,
// which includes the added tools): a live change is not sent (it would skip the hardening), and the owner is told it waits for a restart.
// A call that fails or runs out of time is logged by NAME (never a value) and told to the owner; the next change tries again.
import { createHash } from 'node:crypto'
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk'
import { WORKER_MCP_APP } from '@talos-app/protocol'
import type { Clock } from '../clock.ts'
import { toSdkMcpServers } from '../mcp-added/sdk-shape.ts'
import { addedMcpServers } from '../mcp-added/store.ts'
import { bounded, TimedOut } from '../sdk-thread/runner-util.ts'

/** setMcpServers starts each stdio server and reaches each web address: a slow one must not hold Main's tick. */
export const ADDED_MCP_TIMEOUT_MS = 30_000

type Servers = Record<string, McpServerConfig>
export type SetMcpServers = (
  servers: Servers,
) => Promise<{ added?: string[]; removed?: string[]; errors?: Record<string, string> }>

/** `base` (talos-app and anything else the launch already carries) plus the added tools; base wins a name. */
export function withAddedMcp(home: string, base: Servers | undefined): Servers {
  const added = toSdkMcpServers(addedMcpServers(home))
  const out: Servers = { ...added, ...base }
  // an added tool never replaces Talos's own server, whatever the file says
  if (base?.[WORKER_MCP_APP]) out[WORKER_MCP_APP] = base[WORKER_MCP_APP]
  return out
}

/** What the launch carries that is not an added tool (talos-app): the part a live set must send again. */
export function baseMcpServers(home: string, carried: Servers | undefined): Servers | undefined {
  if (!carried) return undefined
  const added = new Set(addedMcpServers(home).map((s) => s.name))
  return Object.fromEntries(Object.entries(carried).filter(([n]) => !added.has(n) || n === WORKER_MCP_APP))
}

/** A fingerprint of what the SDK was given, so a change is seen without keeping the values around or printing them. */
// An in-process server (talos-app) holds a live object, so only its name counts.
const signature = (s: Servers) =>
  createHash('sha256')
    .update(JSON.stringify(Object.entries(s).map(([n, c]) => [n, c.type === 'sdk' ? 'sdk' : c])))
    .digest('hex')

/** A fingerprint of the added list on disk (names and values, never printed). */
const listSignature = (home: string) =>
  createHash('sha256')
    .update(JSON.stringify(addedMcpServers(home)))
    .digest('hex')

export class AddedMcpSync {
  private applied = ''
  /** How many live sets have been tried; the Tools list reads again when it moves (#1619). */
  applyCount = 0
  private running = false
  /** The added list as Main's launch read it, and the one change already told about. */
  private readonly atStart: string
  private toldRestart = ''

  constructor(
    private readonly d: {
      home: string
      clock: Clock
      audit: (event: string, fields?: Record<string, string>) => void
      /** One plain line for the owner's thread. */
      say?: (text: string) => void
      timeoutMs?: number
    },
  ) {
    this.atStart = listSignature(d.home)
  }

  /** The launch's own set (`baseMcpServers` of what it handed over), kept for `tickFor`. */
  private base: Servers | undefined

  /** What the launch handed over in `options.mcpServers`. */
  started(servers: Servers | undefined) {
    this.applied = signature(servers ?? {})
    this.base = baseMcpServers(this.d.home, servers)
  }

  /**
   * Main's hook, once its query is initialised (phase running): a tick with that query's own setter and the launch's set. The added
   * tools never ride in the start options (a key there shows in `ps`). A failed tick is logged, never thrown.
   */
  tickFor(child: { setMcpServers?: SetMcpServers } | null | undefined, current: () => boolean): void {
    if (child)
      void this.tick(child.setMcpServers?.bind(child), this.base, current).catch(() =>
        this.d.audit('main_added_mcp_failed'),
      )
  }

  /**
   * One tick: if the list on disk is not what the query has, set it. `base` is the launch's own set (talos-app, whose in-process
   * server instance must be sent again or the call would drop it). `current` says this query is still Main's.
   */
  async tick(set: SetMcpServers | undefined, base: Servers | undefined, current: () => boolean): Promise<void> {
    if (!set || this.running) return
    // without talos-app in the base (the lock's file, or an explicit --mcp-config file, carries it) a live set would drop it and skip the
    // file's checks: a change waits for a restart, and the owner is told once
    if (!base?.[WORKER_MCP_APP]) {
      const now = listSignature(this.d.home)
      if (now !== this.atStart && now !== this.toldRestart && current()) {
        this.toldRestart = now
        this.d.audit('main_added_mcp_waits')
        this.d.say?.(
          'Main reads its tools when it starts: a tool you added or removed shows up there after Main restarts.',
        )
      }
      return
    }
    const want = withAddedMcp(this.d.home, base)
    const sig = signature(want)
    if (sig === this.applied) return
    this.running = true
    const names = Object.keys(want).filter((n) => n !== WORKER_MCP_APP)
    let failed: string[]
    try {
      const r = await bounded(this.d.clock, set(want), this.d.timeoutMs ?? ADDED_MCP_TIMEOUT_MS)
      failed = Object.keys(r.errors ?? {})
    } catch (e) {
      // the error text can echo a header: only the kind is kept
      failed = names
      this.d.audit('main_added_mcp_call_failed', { why: e instanceof TimedOut ? 'timeout' : 'error' })
    } finally {
      this.running = false
    }
    if (!current()) return
    // marked even after a failure: one try per change, so a dead server does not repeat every tick; a new change, or a restart, tries again
    this.applied = sig
    this.applyCount++
    this.d.audit('main_added_mcp', { servers: names.join(','), failed: failed.join(',') })
    if (failed.length > 0)
      this.d.say?.(`Main could not start these tools: ${failed.join(', ')}. Check them under Add a tool.`)
  }
}
