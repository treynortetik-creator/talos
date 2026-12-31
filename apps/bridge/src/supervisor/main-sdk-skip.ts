// Main's share of the thread rule (sdk-thread/mcp-stall.ts): a tool server the CLI gave up on after a slow start (25 s or more) is
// left out of Main's next starts for an hour, told once in the main chat. The record is Main's own file; any problem with it, in reading
// or writing, means Main starts exactly as it always did. Talos's own servers are never left out.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { readJsonFile, removeFile, writeJsonAtomic } from '../fsutil.ts'
import { readAddedMcp } from '../mcp-added/store.ts'
import { readMcpOff, withMcpOff } from '../mcp-off.ts'
import { startingOf } from '../mcp-off-list.ts'
import {
  afterSlowStart,
  isRemote,
  type McpSkip,
  mcpDroppedLine,
  mcpMissingNote,
  skipStands,
  slowRows,
  TALOS_OWNED,
} from '../sdk-thread/mcp-stall.ts'
import type { Clock, SdkQuery } from '../sdk-thread/port.ts'
import { blocksOnMcpConnect } from '../sdk-thread/query-environment.ts'

const FILE = 'main-mcp-skip.json'

export class MainMcpSkip {
  private home = ''
  private key = ''
  private fresh = false
  constructor(private d: { wallMs: () => number; audit: (e: string, f?: Record<string, string>) => void }) {}

  /** The record, or null: a file that is missing or does not read as a skip is no skip. */
  read(): McpSkip | null {
    const v = this.home ? readJsonFile<Partial<McpSkip>>(join(this.home, FILE)) : undefined
    const whole = typeof v?.at === 'number' && typeof v.key === 'string' && Array.isArray(v.names)
    return whole && v.names?.every((n) => typeof n === 'string') ? (v as McpSkip) : null
  }
  write(skip: McpSkip | null) {
    try {
      if (skip) writeJsonAtomic(join(this.home, FILE), skip)
      else removeFile(join(this.home, FILE))
    } catch {
      this.d.audit('main_mcp_skip_failed')
    }
  }
  /** The owner's Restart: the next launch tries every server. */
  restart() {
    this.fresh = true
  }
  clear() {
    this.write(null)
  }

  /** Before a start: leaves the servers out (settings) and tells the agent, while the record stands. The names left out. */
  before(options: Options, home: string, agentDir: string): string[] {
    try {
      this.home = home
      const hash = createHash('sha256').update(JSON.stringify([readAddedMcp(home).servers, readMcpOff(home)]))
      const file = options.extraArgs?.['mcp-config']
      this.key = (file ? hash.update(readFileSync(file)) : hash).digest('hex')
      const skip = this.read()
      if (this.fresh) {
        this.fresh = false
        if (skip) this.clear()
        return []
      }
      const names = (skip?.names ?? []).filter((n) => !TALOS_OWNED.has(n))
      if (!skip || options.resume === undefined || !names.length || !skipStands(skip, this.key, this.d.wallMs()))
        return []
      // the settings are a file path with guards installed and on a Mac: read (never written), and passed on as inline JSON
      const given = options.settings
      const text =
        typeof given === 'string'
          ? given.trimStart().startsWith('{')
            ? given
            : readFileSync(resolve(agentDir, given), 'utf8')
          : '{}'
      const base = typeof given === 'object' ? { ...given } : JSON.parse(text)
      const next = JSON.stringify({
        ...base,
        deniedMcpServers: withMcpOff(Array.isArray(base.deniedMcpServers) ? base.deniedMcpServers : [], names),
      })
      const prompt = options.systemPrompt
      if (prompt && typeof prompt === 'object' && 'preset' in prompt)
        options.systemPrompt = {
          ...prompt,
          append: [prompt.append, mcpMissingNote(names)].filter(Boolean).join('\n\n'),
          snapshot: false,
        }
      options.settings = next
      return names
    } catch {
      this.d.audit('main_mcp_skip_failed')
      return []
    }
  }

  /** The names left out show as starting in the Tools tab, the same as a server switched on again. */
  listed(q: SdkQuery, names: string[]) {
    for (const n of names) startingOf(q).add(n)
  }

  /** After init: a slow start names the servers the CLI gave up on (the thread rule), and the owner is told once. Never throws. */
  async after(o: {
    q: SdkQuery
    clock: Clock
    since: number
    options: Options
    say: (t: string) => void
    current: () => boolean
  }) {
    try {
      if (!this.home || o.options.resume === undefined || !blocksOnMcpConnect(o.options.env)) return
      const rows = (await slowRows(o.q, o.clock, o.since, o.current)).filter((r) => !TALOS_OWNED.has(r.name))
      const remote = rows.filter((r) => r.config === undefined || isRemote(r.config)).map((r) => r.name)
      const prev = this.read()
      const next = afterSlowStart(
        prev,
        rows.map((r) => r.name),
        remote,
        this.key,
        this.d.wallMs(),
      )
      if (!o.current() || JSON.stringify(next) === JSON.stringify(prev)) return
      if (next?.untold) {
        o.say(mcpDroppedLine('Main', next.names))
        delete next.untold
      }
      this.write(next)
    } catch {
      this.d.audit('main_mcp_skip_failed')
    }
  }
}
