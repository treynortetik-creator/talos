// "Add Nyx to agents" on the Mac: the owner's signed ask sets an agent's approval, the one shared `agents` grant at Nyx is signed in
// once (browser consent through the same relay return as Memory), and the hub mints a short-lived header for an approved agent only.
// Read-only: the two read tools. The bridge is the per-agent gate; Nyx sees one grant.
import { statSync } from 'node:fs'
import { effectiveSessionOpts, type NyxAgentRowT, supervisorFresh, threadSessionMode } from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { mainLaunchPath } from '../guards/main-launch.ts'
import { readOsSandboxSwitch } from '../guards/os-sandbox.ts'
import { type TrustedBridge, tempRoots, trustedBridge } from '../guards/os-sandbox-folder.ts'
import type { NyxClient, NyxResult } from '../nyx-signin.ts'
import { readSdkWorkersRaw } from '../sdk-thread/store.ts'
import { WorkersReader } from '../worker/files.ts'
import { nyxEntryProblem, savedNyxUrl } from './entry.ts'
import { approvals, clearApprovals, isApproved, seenAll, setApproved, setSeen } from './files.ts'

/** How long the browser sign-in may take before the row says it was not finished (as long as Nyx's own sign-in page). */
const CONSENT_MS = 5 * 60_000
export type MintResult = { ok: true; token: string } | { ok: false; code: string }
type Ask = { op: string; agent?: string | undefined; nyx_url?: string | undefined }

const originOf = (u: string | undefined): string | undefined => {
  try {
    return u ? new URL(u).origin : undefined
  } catch {
    return undefined
  }
}

const RESTART = 'Takes effect when the agent restarts.'

export class NyxAgents {
  /** The bridge Talos recorded (a test sets it); undefined: read the record. */
  trusted: TrustedBridge | null | undefined
  private chains = new Map<string, Promise<unknown>>()
  private consent: { url: string; at: number } | undefined

  constructor(
    private readonly ctx: BridgeContext,
    readonly client: NyxClient,
  ) {}

  /** Listed as `nyx-agents/1` once an address is saved. */
  get available(): boolean {
    return this.client.available
  }

  private get home(): string {
    return this.ctx.paths.home
  }

  /** One step at a time per agent: two taps are one approval, and a remove is never overtaken by an add. */
  private serial<T>(key: string, step: () => Promise<T> | T): Promise<T> {
    const run = (this.chains.get(key) ?? Promise.resolve()).then(step, step)
    this.chains.set(
      key,
      run.catch(() => {}),
    )
    return run
  }

  /** Main first, then each live thread (the rule the app's list uses), with the state of each. */
  async rows(): Promise<NyxAgentRowT[]> {
    const cfg = this.ctx.config.config
    const now = this.ctx.clock.now()
    const ok = await this.client.status().then(
      (s) => (s.state === 'signed_in' ? 'in' : 'out'),
      () => 'locked',
    )
    const panes = new WorkersReader(this.home).read()
    const given = approvals(this.home)
    const seen = seenAll(this.home)
    const sandbox = readOsSandboxSwitch(this.home)
    const threads = cfg.threads.filter((t) => !t.archived && t.kind !== 'system' && t.id !== cfg.default_thread)
    // only a supervisor that says it adds Nyx (the Mac app's does not yet) can make the entry reach a session; the launch's own check on
    // where the helper sits is the same one that decides whether the entry is built
    const unfit = !supervisorFresh(panes, now)
      ? "Talos's supervisor is not running."
      : !panes?.supervisor.nyx_agents
        ? "This version of Talos's supervisor does not add Nyx to agents yet."
        : nyxEntryProblem(this.trusted === undefined ? trustedBridge() : this.trusted, tempRoots(), {
            talosHome: this.home,
          })
    const startOf = (id: string): number | undefined => {
      try {
        if (id === 'main') return statSync(mainLaunchPath(this.home)).mtimeMs
        const at =
          (panes?.threads[id]?.pane_pid ?? 0) > 0
            ? panes?.threads[id]?.started_at
            : readSdkWorkersRaw(this.home).threads?.[id]?.started_at
        const t = typeof at === 'string' ? Date.parse(at) : Number.NaN
        return Number.isFinite(t) ? t : undefined
      } catch {
        return undefined
      }
    }
    return [{ id: 'main' }, ...threads].map((a): NyxAgentRowT => {
      const id = a.id
      const row = (state: string, why?: string, tools?: string[]): NyxAgentRowT => ({
        id,
        state,
        ...(why ? { why } : {}),
        ...(tools ? { tools } : {}),
      })
      const thread = threads.find((t) => t.id === id)
      if (thread && threadSessionMode(cfg, id) !== 'dedicated') return row('uses_main')
      if (thread && !sandbox && effectiveSessionOpts(cfg, id).mcp_allow === undefined)
        return row('unavailable', 'This thread has no MCP list and the extra lock is off, so Talos cannot add it.')
      if (unfit) return row('unavailable', unfit)
      if (!Object.hasOwn(given, id)) return row('off')
      if (ok === 'locked') return row('failed', 'The secret store is locked.')
      if (ok === 'out')
        return (given[id]?.at ?? 0) + CONSENT_MS < now
          ? row('failed', 'The Nyx sign-in was not finished.')
          : row('pending', 'Finish signing in to Nyx.')
      const s = seen[id]
      if (s) return row(s.state, s.why, s.tools)
      const started = startOf(id)
      if (started !== undefined && (given[id]?.at ?? 0) > started) return row('pending', RESTART)
      const pane = id === 'main' ? !this.ctx.independentOfMain : (panes?.threads[id]?.pane_pid ?? 0) > 0
      return row('pending', pane ? 'Configured, not checked.' : RESTART)
    })
  }

  /** The owner's signed ask. The address must be the saved one, and the agent a row of the list that can take it. */
  async handle(f: Ask): Promise<NyxResult & { agents?: NyxAgentRowT[] }> {
    const agent = f.agent
    if (f.op === 'agents') return { state: 'ok', agents: await this.rows() }
    if (!agent || (f.op !== 'agent_add' && f.op !== 'agent_remove')) return { state: 'unavailable' }
    if (f.op === 'agent_remove') {
      await this.serial(agent, () => {
        setApproved(this.home, agent, null)
        setSeen(this.home, agent, null)
      })
      return { state: 'ok', agents: await this.rows() }
    }
    const saved = originOf(savedNyxUrl(this.home))
    if (!saved || originOf(f.nyx_url) !== saved) return { state: 'unavailable' }
    const row = (await this.rows()).find((r) => r.id === agent)
    if (!row || row.state === 'uses_main' || row.state === 'unavailable') return { state: 'unavailable' }
    await this.serial(agent, () => {
      if (isApproved(this.home, agent)) return
      setSeen(this.home, agent, null) // a start before this approval says nothing about it
      setApproved(this.home, agent, this.ctx.clock.now())
    })
    const url = await this.signInOnce()
    return { state: 'ok', ...(url ? { url } : {}), agents: await this.rows() }
  }

  /** The browser address to finish, when the grant is not there yet; two taps at once share one. */
  private signInOnce(): Promise<string | undefined> {
    return this.serial('*sign-in', async () => {
      try {
        if ((await this.client.status()).state === 'signed_in') return undefined
        if (this.consent && this.ctx.clock.now() - this.consent.at < CONSENT_MS) return this.consent.url
        const r = await this.client.signIn()
        if (r.url) this.consent = { url: r.url, at: this.ctx.clock.now() }
        return r.url
      } catch {
        return undefined // the store is locked, or Nyx is down: the row says so
      }
    })
  }

  /** Memory's sign-out: the agents' grant is revoked at Nyx too, and every agent is off. */
  async signOut(): Promise<void> {
    this.consent = undefined
    clearApprovals(this.home)
    await this.client.signOut().catch(() => {})
  }

  /**
   * A header for an approved agent. The approval is read again after the token arrives, so a remove that came meanwhile wins and
   * no header goes out.
   */
  async mint(agent: string): Promise<MintResult> {
    if (!isApproved(this.home, agent)) return { ok: false, code: 'not_approved' }
    const token = await this.client.token().catch(() => 'timeout' as const)
    if (token === 'signed_out' || token === 'expired' || token === 'timeout') return { ok: false, code: token }
    if (!isApproved(this.home, agent)) return { ok: false, code: 'not_approved' }
    return { ok: true, token }
  }
}
