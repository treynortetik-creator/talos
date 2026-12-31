// config.json: load, validate, patch and write atomically (spec 1.2, 3.4). The Mac file is authoritative; every write
// bumps `rev` and the caller emits `config.sync`.

import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  AgentConfig,
  type AgentConfigT,
  activeThreadsIssue,
  applyMergePatch,
  BRIDGE_TOTAL_CAP_ENFORCED,
  checkConfigPatch,
  clearArchivedSessions,
  clearUnswitchedSessions,
  DRIVING_MAX_MS,
  HIGH_RISK_SETTING_PATHS,
  isInheritedName,
  jcs,
  LibraryPinList,
  NO_MESSAGE_YET,
  newThreadNameIssue,
  otherAgent,
  phoneValueIssue,
  projectIssue,
  resolveThreadsPatch,
  reusedThreadIssue,
  sessionFieldsIssue,
  settleAgentThreads,
  settleProjects,
  stampProjects,
  subThreadPatchIssue,
  threadAgentIssue,
  threadOptsIssue,
  threadPatchIssue,
  threadRemovalIssue,
  validateAgentConfig,
  withDeletedThreads,
  withoutPastSnoozes,
  writeSwitchOnFirstUse,
} from '@talos-app/protocol'
import { withoutGoneThreadRules } from './always-rules.ts'
import { saveConfigVersion } from './config-history.ts'
import { DESKTOP_REFUSED_ELSEWHERE, splitDesktopPatch, writeDesktopHandoff } from './desktop-handoff.ts'
import { takeHandovers, writeHandovers } from './folders/handover.ts'
import type { CopiedFile } from './folders/handover-files.ts'
import { settleProjectFolders } from './folders/project-folder.ts'
import { mtimeMs, readJsonFile, writeJsonAtomic } from './fsutil.ts'
import { rememberSwitch } from './guards/os-sandbox-record.ts'
import {
  clearedPaths,
  isCleared,
  lossesOf,
  pathsWithin,
  quarantineArchivedSessions,
  restoreLosses,
  stripRetired,
} from './keep-unknown.ts'
import type { Logger } from './log.ts'
import { whoseThreads } from './other-agents/whose.ts'
import { configuredRuntime, readSdkDefault, sdkDesktopPath } from './sdk-thread/default-runtime.ts'
import { offeredAgents } from './thread-agents.ts'
import { recordedWrite } from './tripwire.ts'
import { defaultWorkerRoots, optionCPatchIssue, type WorkerRoots } from './worker/patch-check.ts'

export type PatchResult =
  | { ok: true; config: AgentConfigT }
  | {
      ok: false
      code: 'config_field_forbidden' | 'config_conflict' | 'bad_frame' | 'stepup_required' | 'thread_session_refused'
      message: string
    }

/** What `parseConfig` needs from a schema; tests hand in an older, smaller one to play a build that knows fewer keys. */
export type ConfigSchema = { safeParse(v: unknown): ReturnType<typeof AgentConfig.safeParse> }

export function parseConfig(
  value: unknown,
  schema: ConfigSchema = AgentConfig,
): { ok: true; config: AgentConfigT } | { ok: false; message: string } {
  const r = schema.safeParse(value)
  if (!r.success)
    return { ok: false, message: `config.json invalid at ${r.error.issues[0]?.path.join('.') || '(root)'}` }
  const issues = validateAgentConfig(r.data)
  if (issues.length) return { ok: false, message: issues[0] as string }
  return { ok: true, config: r.data }
}

/** A thread in `next` that is not in `cur` and whose id every object already has (`constructor`). Stored ones are left alone. */
export function newInheritedThread(cur: AgentConfigT, next: AgentConfigT): string | undefined {
  const had = new Set(cur.threads.map((t) => t.id))
  return next.threads.find((t) => !had.has(t.id) && isInheritedName(t.id))?.id
}
const inheritedMessage = (id: string) =>
  `thread id "${id}" is a name every object already has; pick another id (the slug of the name gets _thread added)`

type SubThreadFlag =
  | 'subthreads_supported'
  | 'subthreads_own_folder'
  | 'subthreads_shared_folder'
  | 'subthreads_folderless_parent'
  | 'projects'

/** ConfigFile's sub-thread capability options, each read through `flag` (the supervisor's workers.json, while it is fresh). */
export function supervisorFlagOpts(flag: (key: SubThreadFlag) => boolean) {
  return {
    subthreadsSupported: () => flag('subthreads_supported'),
    subthreadsOwnFolder: () => flag('subthreads_own_folder'),
    subthreadsSharedFolder: () => flag('subthreads_shared_folder'),
    subthreadsFolderlessParent: () => flag('subthreads_folderless_parent'),
    projectsSupported: () => flag('projects'),
  }
}

/** What some threads are always saved with: archived ones, another agent's and projects, with since when their thread is their own. */
const settled = (was: AgentConfigT, c: AgentConfigT, first?: { thread: string; at: number }): AgentConfigT =>
  stampProjects(was, settleProjects(settleAgentThreads(clearArchivedSessions(c))), first)

/** How old a project's first message may be for its own time to count (`noteFirstMessage`). */
const FIRST_MESSAGE_MAX_AGE_MS = 10 * 60_000

export class ConfigFile {
  private current!: AgentConfigT
  private defaultOn = false
  get sdkDefault(): boolean {
    return this.defaultOn
  }
  private seenMtime = -1
  private heldForOldApp = false
  /** Canonical form of the last config the relay was told about. */
  private syncedKey = ''

  private readonly roots: WorkerRoots
  private readonly log: Pick<Logger, 'warn'> | undefined
  private readonly schema: ConfigSchema
  private readonly macApp: () => boolean
  private readonly macSubThreads: () => boolean
  private readonly macOwnFolder: () => boolean
  private readonly macSharedFolder: () => boolean
  private readonly macFolderlessParent: () => boolean
  private readonly macProjects: () => boolean
  readonly countsArchived: () => boolean

  constructor(
    private readonly path: string,
    opts: {
      countsArchived?: () => boolean
      roots?: WorkerRoots
      /** Is the Mac app here to take desktop.json settings (docs/desktop-settings-handoff.md)? Absent = this machine's platform is macOS. */
      macApp?: () => boolean
      log?: Pick<Logger, 'warn'>
      schema?: ConfigSchema
      /** Does the Mac app check a sub-thread's folder before every start (workers.json, while its heartbeat is fresh)? Absent = no: no thread gets a parent. */
      subthreadsSupported?: () => boolean
      /** Does it also start a dedicated sub-thread in its own folder outside the parent's? Absent = no (the old inside-only rule). */
      subthreadsOwnFolder?: () => boolean
      /** Does it also start a dedicated sub-thread with no folder, or its parent's own, in the parent's folder? Absent = no (the old refusal). */
      subthreadsSharedFolder?: () => boolean
      /** Does it also start a dedicated sub-thread with a folder of its own under a parent with none? Absent = no (refused). */
      subthreadsFolderlessParent?: () => boolean
      /** Does it start a project as one (projects.ts)? Absent = no: no thread becomes a project. */
      projectsSupported?: () => boolean
    } = {},
  ) {
    this.countsArchived = opts.countsArchived ?? (() => BRIDGE_TOTAL_CAP_ENFORCED)
    this.roots = opts.roots ?? defaultWorkerRoots(path)
    this.macApp = opts.macApp ?? (() => process.platform === 'darwin')
    this.macSubThreads = opts.subthreadsSupported ?? (() => false)
    this.macOwnFolder = opts.subthreadsOwnFolder ?? (() => false)
    this.macSharedFolder = opts.subthreadsSharedFolder ?? (() => false)
    this.macFolderlessParent = opts.subthreadsFolderlessParent ?? (() => false)
    this.macProjects = opts.projectsSupported ?? (() => false)
    this.log = opts.log
    this.schema = opts.schema ?? AgentConfig
  }

  /** The folders a thread may never work in, as the writes judge them (the agent folder too, when the process knows it). */
  get folderRoots(): WorkerRoots {
    return this.roots
  }

  /**
   * A reading (or a write) of config.json that worked is the lock's last good state (guards/os-sandbox-record.ts), so switching the extra
   * lock on and then damaging the file before the next start keeps it on. An `on` that cannot be written down is said in the log.
   */
  private keepSwitch(c: AgentConfigT): void {
    const on = c.os_sandbox === true
    if (rememberSwitch(dirname(this.path), on) === 'failed' && on)
      this.log?.warn(
        'the extra lock is on but could not be written down as the last good state: a damaged config.json would read as off',
      )
  }

  /** Loads (throws a readable error when missing or invalid). */
  load(): AgentConfigT {
    const raw = readJsonFile(this.path)
    if (raw === undefined) throw new Error(`cannot read ${this.path}; run: talos-app init`)
    const r = parseConfig(raw, this.schema)
    if (!r.ok) throw new Error(r.message)
    // no switch written, no thread on its own session (it never ran): written so on the next write (thread-sessions.ts)
    this.current = clearUnswitchedSessions(r.config)
    this.defaultOn = readSdkDefault(this.current, sdkDesktopPath(this.roots.talosHome, this.roots.home))
    this.keepSwitch(this.current)
    this.seenMtime = mtimeMs(this.path)
    return this.current
  }

  get config(): AgentConfigT {
    if (!this.current) this.load()
    return this.current
  }

  threadIds(): string[] {
    return this.config.threads.filter((t) => !t.archived).map((t) => t.id)
  }

  thread(id: string) {
    return this.config.threads.find((t) => t.id === id)
  }

  /** True (and reloaded) when another process or the owner edited the file. A hand edit that leaves `rev` alone bumps it. */
  reloadIfChanged(): boolean {
    const base = this.current
    const changed = this.reloadConfig()
    this.noticeRuntime(base, changed)
    return changed
  }

  private noticeRuntime(base: AgentConfigT | undefined, changed: boolean) {
    if (!this.current) return
    const previous = this.defaultOn
    this.defaultOn = readSdkDefault(this.current, sdkDesktopPath(this.roots.talosHome, this.roots.home))
    if (base && (changed || previous !== this.defaultOn)) this.runtimeSetBy(base, this.current, () => false, previous)
  }

  /** Apply both limits to edits on disk and to patches. A restore can raise the active count without adding a row. */
  private threadLimit(after: AgentConfigT, before = this.current ?? { threads: [] }): string | null {
    return activeThreadsIssue(before, after) ?? (this.countsArchived() ? activeThreadsIssue(before, after, true) : null)
  }

  /** Leave an over-limit file on disk alone and keep the last good config. */
  private refusedOverCap(c: AgentConfigT): boolean {
    const over = this.threadLimit(c)
    this.heldForOldApp = over !== null && this.countsArchived()
    if (over) this.log?.warn(`config.json not loaded: ${over}; the last good config stays`, { path: this.path })
    return over !== null
  }

  // An edit held back by an old window becomes readable when it closes, without another disk write.
  private alreadyRead(m: number): boolean {
    return m === this.seenMtime && (!this.heldForOldApp || this.countsArchived())
  }

  private reloadConfig(): boolean {
    const m = mtimeMs(this.path)
    // `refresh()` may already have loaded an outside write (and moved seenMtime): it still has to be bumped and synced here
    const pending = this.refreshedFromRev
    if (this.alreadyRead(m) && pending === undefined) return false
    if (pending !== undefined && this.current && this.alreadyRead(m)) {
      // the file changed again after that write and `refresh()` did not take it: nothing to write over, and the bump stays pending
      const now = parseConfig(readJsonFile(this.path), this.schema)
      if (now.ok && this.threadLimit(now.config)) return false
      this.refreshedFromRev = undefined
      const cur = this.current
      const unswitched = clearUnswitchedSessions(cur)
      this.current = clearArchivedSessions(unswitched)
      this.keepSwitch(this.current)
      if (this.current.rev <= pending || this.current !== cur)
        this.write({ ...this.current, rev: Math.max(this.current.rev, pending + 1) })
      return true
    }
    const before = this.current ? jcs(this.current) : ''
    const raw = readJsonFile(this.path)
    const r = raw === undefined ? undefined : parseConfig(raw, this.schema)
    this.seenMtime = m
    if (!r?.ok) return false // keep the last good config (and the pending bump); the owner is probably mid-edit
    if (this.refusedOverCap(r.config)) return false
    this.refreshedFromRev = undefined
    if (jcs(r.config) === before && pending === undefined) return false
    const prevRev = pending ?? (this.current ? this.current.rev : -1)
    const unswitched = clearUnswitchedSessions(r.config)
    if (unswitched !== r.config)
      this.log?.warn(
        'config.json: a thread was set to its own session with no dedicated.enabled; it stays shared until the switch is on',
        { threads: r.config.threads.filter((t) => t.session === 'dedicated').map((t) => t.id) },
      )
    this.current = clearArchivedSessions(unswitched)
    this.keepSwitch(this.current)
    if (this.current.rev <= prevRev || this.current !== r.config)
      this.write({ ...this.current, rev: Math.max(this.current.rev, prevRev + 1) })
    return true
  }

  /**
   * Picks up another process's write, READ ONLY (a worker-mode process: the live bridge owns rev bumps and config.sync).
   * An unreadable file keeps the last good config.
   */
  refresh(): void {
    const m = mtimeMs(this.path)
    if (this.alreadyRead(m)) {
      this.noticeRuntime(this.current, false)
      return
    }
    const base = this.current
    const raw = readJsonFile(this.path)
    const r = raw === undefined ? undefined : parseConfig(raw, this.schema)
    this.seenMtime = m
    const ok = !!r?.ok && !this.refusedOverCap(r.config)
    if (r?.ok && ok) {
      // the live poll must still see this write (rev bump + config.sync): remember the rev it replaced
      if (base && this.refreshedFromRev === undefined && jcs(r.config) !== jcs(base)) this.refreshedFromRev = base.rev
      this.current = clearUnswitchedSessions(r.config)
    }
    this.noticeRuntime(base, ok)
  }

  /** The rev `refresh()` replaced when it loaded an outside write that `reloadIfChanged()` has not yet reported. */
  private refreshedFromRev: number | undefined

  markSynced(config: AgentConfigT) {
    this.syncedKey = jcs(config)
  }
  /** The relay must get the config again, changed or not. */
  markUnsynced() {
    this.syncedKey = ''
  }
  needsSync(): boolean {
    return jcs(this.config) !== this.syncedKey
  }

  /** The Mac app reports that it checks a sub-thread's folder before every start; only then may a thread get a parent. */
  subthreadsSupported(): boolean {
    try {
      return this.macSubThreads()
    } catch {
      return false
    }
  }

  /** The supervisor starts a dedicated sub-thread in its own existing folder outside its parent's. */
  subthreadsOwnFolder(): boolean {
    try {
      return this.macOwnFolder()
    } catch {
      return false
    }
  }

  /** The supervisor starts a dedicated sub-thread with no folder, or its parent's own, in its parent's folder. */
  subthreadsSharedFolder(): boolean {
    try {
      return this.macSharedFolder()
    } catch {
      return false
    }
  }

  /** The supervisor starts a dedicated sub-thread with a folder of its own under a parent with none (judged against the agent folder). */
  subthreadsFolderlessParent(): boolean {
    try {
      return this.macFolderlessParent()
    } catch {
      return false
    }
  }

  /** The supervisor starts a project as one. */
  projectsSupported(): boolean {
    try {
      return this.macProjects()
    } catch {
      return false
    }
  }

  /** Does another agent than Claude answer in this thread: by the name saved with it, else by other-agents/whose.ts? Read now. */
  anotherAgents(id: string): boolean {
    const { talosHome, home } = this.roots
    if (otherAgent(this.thread(id)) !== undefined) return true
    return whoseThreads(talosHome, sdkDesktopPath(talosHome, home))(id) === 'other'
  }

  /** The agents besides Claude a new thread may have on this Mac now (thread-agents.ts). */
  private offeredAgents(): string[] {
    return offeredAgents(this.roots.talosHome) ?? []
  }

  /** What the sub-thread rule is judged with. */
  subThreadOpts(): { macSupports: boolean; ownFolder: boolean; sharedFolder: boolean; folderlessParent: boolean } {
    return {
      macSupports: this.subthreadsSupported(),
      ownFolder: this.subthreadsOwnFolder(),
      sharedFolder: this.subthreadsSharedFolder(),
      folderlessParent: this.subthreadsFolderlessParent(),
    }
  }

  /**
   * Told the id of a thread whose `runtime` someone other than the terminal flip (sdk-thread/terminal-flip.ts) just set: a patch that
   * NAMES `runtime` for it (even to the value it has: that is the owner's choice; not an agent's patch, which carries every thread
   * whole), or a write that changed it. The flip drops its record.
   */
  onRuntimeSet: ((threadId: string) => void) | undefined

  private runtimeSetBy(
    base: AgentConfigT,
    now: AgentConfigT,
    named: (id: string) => boolean,
    previous = this.defaultOn,
  ): void {
    if (!this.onRuntimeSet) return
    for (const t of now.threads) {
      const before = base.threads.find((o) => o.id === t.id)
      if (
        named(t.id) ||
        (before !== undefined &&
          (before.runtime !== t.runtime ||
            configuredRuntime(base, before, previous) !== configuredRuntime(now, t, this.defaultOn)))
      ) {
        try {
          this.onRuntimeSet(t.id)
        } catch (e) {
          this.log?.warn('runtime-set notice failed', { error: (e as Error).message })
        }
      }
    }
  }

  /** A message goes to the thread's own session: a new project's first one is kept (projects.ts). When it can't be, the project goes on asking. */
  noteFirstMessage(thread: string, sent: string | undefined, now: number): void {
    if (this.thread(thread)?.session_opts?.project_since !== NO_MESSAGE_YET) return
    // the message's own time, as its row has it, or it would count as older itself; only when that is within the last ten minutes, else now
    const own = Date.parse(sent ?? '')
    const at = own <= now && now - own <= FIRST_MESSAGE_MAX_AGE_MS ? own : now
    try {
      this.update((c) => c, { first: { thread, at } })
    } catch (e) {
      this.log?.warn("a project's first message was not noted", { thread, error: (e as Error).message })
    }
  }

  /** Writes `next` with rev bumped. `flip`: the write is the terminal flip's own (it is not told to the flip). `first`: a project's first message. */
  update(
    mutate: (c: AgentConfigT) => AgentConfigT,
    opts: { setsTrustMode?: boolean; flip?: boolean; first?: { thread: string; at: number } } = {},
  ): AgentConfigT {
    this.reloadIfChanged()
    const base = this.config
    const previous = this.defaultOn
    const next = mutate(structuredClone(base))
    const checked = parseConfig({ ...next, rev: base.rev + 1 }, this.schema)
    if (!checked.ok) throw new Error(checked.message)
    const inherited = newInheritedThread(base, checked.config)
    if (inherited) throw new Error(inheritedMessage(inherited))
    const nameTaken = newThreadNameIssue(base, checked.config)
    if (nameTaken) throw new Error(nameTaken)
    const over = this.threadLimit(checked.config, base) ?? reusedThreadIssue(base, checked.config)
    if (over) throw new Error(over)
    // the same Mac-only rule as a patch, so a tool that writes through update() cannot skip it
    const macOnly = threadOptsIssue(base, checked.config)
    if (macOnly) throw new Error(macOnly)
    // who answers a thread is the owner's choice in the app, never a tool's
    const agent = threadAgentIssue(base, checked.config, { owner: false, offers: [] })
    if (agent) throw new Error(agent)
    const project = projectIssue(base, checked.config, { owner: false, macSupports: this.projectsSupported() })
    if (project) throw new Error(project)
    const sub = subThreadPatchIssue(base, checked.config, this.subThreadOpts())
    if (sub) throw new Error(sub)
    const folders = settleProjectFolders(base, checked.config, this.roots, false)
    if ('issue' in folders) throw new Error(folders.issue)
    // archiving a thread (the agent's archive_thread) also turns its own session off (docs/OPTION-C.md 9.2)
    // a tool turning a thread on, on a config that never wrote the thread-sessions switch, writes it (thread-sessions.ts)
    this.write(
      clearUnswitchedSessions(writeSwitchOnFirstUse(base, settled(base, checked.config, opts.first))),
      opts.setsTrustMode === true,
    )
    this.defaultOn = readSdkDefault(this.current, sdkDesktopPath(this.roots.talosHome, this.roots.home))
    if (!opts.flip) this.runtimeSetBy(base, this.current, () => false, previous)
    return this.current
  }

  /**
   * `config.patch` from the app: allowlist, optimistic concurrency, schema + structure validation. `agent`: the bridge writing a
   * change the agent made (a card or the owner's ask), already checked against the agent's own rules in the settings table, so the
   * phone's off-only rule (the memory browser) does not apply to it.
   */
  applyPatch(
    baseRev: number,
    patch: Record<string, unknown>,
    now: number = Date.now(),
    opts: { agent?: boolean; files?: ReadonlyMap<unknown, readonly CopiedFile[]> } = {},
  ): PatchResult {
    // The four desktop.json switches are not config.json settings: they are checked here and handed to the Mac app (never stored).
    const split = splitDesktopPatch(patch)
    if (split.bad) return { ok: false, code: 'config_field_forbidden', message: `${split.bad} must be true or false` }
    if (Object.keys(split.desktop).length === 0) return this.applyConfigPatch(baseRev, patch, now, opts)
    if (!this.macApp()) return { ok: false, code: 'config_field_forbidden', message: DESKTOP_REFUSED_ELSEWHERE }
    this.reloadIfChanged()
    if (baseRev !== this.config.rev)
      return { ok: false, code: 'config_conflict', message: `config is at rev ${this.config.rev}` }
    const wrote = Object.keys(split.rest).length > 0 ? this.applyConfigPatch(baseRev, split.rest, now, opts) : null
    if (wrote && !wrote.ok) return wrote
    try {
      writeDesktopHandoff(this.roots.talosHome, split.desktop, now)
    } catch (e) {
      return {
        ok: false,
        code: 'bad_frame',
        message: `the Mac app setting was not handed over (${(e as Error).message})${wrote ? '; the other settings in this change were saved' : ''}`,
      }
    }
    return { ok: true, config: this.current }
  }

  private applyConfigPatch(
    baseRev: number,
    sent: Record<string, unknown>,
    now: number,
    opts: { agent?: boolean; files?: ReadonlyMap<unknown, readonly CopiedFile[]> },
  ): PatchResult {
    // the note a thread becomes a project with is a file to write, never a setting (folders/handover.ts)
    const { patch, notes } = takeHandovers(sent)
    if (notes.size > 0 && opts.agent)
      return { ok: false, code: 'config_field_forbidden', message: 'Only the owner can make a thread a project.' }
    // A hand edit not yet picked up must not be judged against the copy in memory: Settings echoes the values it last saw, and a
    // stale `ops_read: true` would otherwise put back what the owner just took away.
    this.reloadIfChanged()
    const check = checkConfigPatch(patch)
    if (!check.ok) return { ok: false, code: 'config_field_forbidden', message: `field not allowed: ${check.path}` }
    // Settings the phone may only turn off (the memory browser kill switch): `on` comes from the Mac.
    const offOnly = opts.agent ? null : phoneValueIssue(patch)
    if (offOnly) return { ok: false, code: 'config_field_forbidden', message: offOnly }
    const cur = this.config
    // A pick of the colour theme replaces one independent value, so it is not judged against the revision: two picks made
    // while the Mac was offline both carry the same old base, and the later one must win, not be refused.
    // A snooze names only the rows it changes, so the same holds for it.
    const independent = !opts.agent && Object.keys(patch).length === 1 && ('theme' in patch || 'snoozed' in patch)
    if (baseRev !== cur.rev && !(independent && baseRev < cur.rev))
      return { ok: false, code: 'config_conflict', message: `config is at rev ${cur.rev}` }
    // Inside an existing thread, keys the app left out keep their value (an older app can't wipe color/topic).
    const effective = Array.isArray(patch.threads)
      ? { ...patch, threads: resolveThreadsPatch(cur.threads, patch.threads) }
      : patch
    const merged = applyMergePatch(cur, effective) as Record<string, unknown>
    clampDriving(merged, now)
    // the schema is tolerant when reading (docs/OPTION-C.md "Compatibility"); what the owner writes is checked strictly
    const fields = sessionFieldsIssue(merged)
    if (fields) return { ok: false, code: 'thread_session_refused', message: fields }
    // Mac-only thread options (ops_read): never turned on from an app patch or an agent card; off and echoes are fine
    const macOnly = threadOptsIssue(cur, merged)
    if (macOnly) return { ok: false, code: 'config_field_forbidden', message: macOnly }
    const checked = parseConfig({ ...merged, rev: cur.rev + 1, version: 1 }, this.schema)
    if (!checked.ok) return { ok: false, code: 'bad_frame', message: checked.message }
    if ('snoozed' in patch && checked.config.snoozed)
      checked.config.snoozed = withoutPastSnoozes(checked.config.snoozed, now)
    const agent = threadAgentIssue(cur, checked.config, { owner: !opts.agent, offers: this.offeredAgents() })
    if (agent) return { ok: false, code: 'config_field_forbidden', message: agent }
    const project = projectIssue(cur, checked.config, { owner: !opts.agent, macSupports: this.projectsSupported() })
    if (project) return { ok: false, code: 'thread_session_refused', message: project }
    const inherited = newInheritedThread(cur, checked.config)
    if (inherited) return { ok: false, code: 'bad_frame', message: inheritedMessage(inherited) }
    // one name per thread: only a thread this patch renames or adds is judged, so a config that already has a pair still saves
    const nameTaken = newThreadNameIssue(cur, checked.config)
    if (nameTaken) return { ok: false, code: 'bad_frame', message: nameTaken }
    const issue =
      threadPatchIssue(checked.config) ??
      this.threadLimit(checked.config, cur) ??
      // a thread the patch leaves out is deleted: only an archived one may go (the app offers it on ``deleted_threads` in the config the Mac sends`)
      threadRemovalIssue(cur, checked.config) ??
      reusedThreadIssue(cur, checked.config)
    if (issue) return { ok: false, code: 'bad_frame', message: issue }
    // the ids this patch deletes are kept, so no later thread takes one (and inherits what is still keyed by it)
    checked.config = withDeletedThreads(cur, checked.config)
    // no more than the schema reads: past it the config would not load
    if (checked.config.deleted_threads) checked.config.deleted_threads = checked.config.deleted_threads.slice(-5000)
    // a side chat that is restored or moved is no longer a throwaway: it never goes by itself (side-chat-drop.ts)
    checked.config.threads = checked.config.threads.map((t) => {
      const was = cur.threads.find((x) => x.id === t.id)
      if (!t.drops || !was || (!(was.archived && !t.archived) && was.parent_id === t.parent_id)) return t
      const { drops: _gone, ...rest } = t
      return rest
    })
    // Option C (docs/OPTION-C.md 9.2), on exactly what gets written: archived threads go back to shared, then the
    // threads this change touches are judged and new thread folders are checked on disk
    // the switch is shown on until it is written: the first thread turned on writes it, so the Mac starts that session; with no
    // switch written, no thread is on its own session (cur is read that way, and so is what is written), so it is the only one
    // (thread-sessions.ts). Judged as asked: a thread that may never have its own session is refused in words, not cleared.
    const asked = writeSwitchOnFirstUse(cur, settled(cur, checked.config), patch)
    // a project's folder: made when it is not there yet, by the owner's own change only (folders/project-folder.ts)
    const folders = settleProjectFolders(cur, asked, this.roots, !opts.agent)
    if ('issue' in folders) return { ok: false, code: 'thread_session_refused', message: folders.issue }
    const refused = (r: Extract<PatchResult, { ok: false }>): PatchResult => {
      folders.undo()
      return r
    }
    const optionC = optionCPatchIssue(cur, asked, this.roots)
    if (optionC) return refused({ ok: false, code: 'thread_session_refused', message: optionC })
    // sub-threads (docs/THREADS.md "Sub-threads"): one level, folder and MCP list inside the parent's, Mac support first
    const sub = subThreadPatchIssue(cur, asked, this.subThreadOpts())
    if (sub) return refused({ ok: false, code: 'bad_frame', message: sub })
    const handed = writeHandovers(cur, asked, notes, opts.files)
    if ('issue' in handed) return refused({ ok: false, code: 'thread_session_refused', message: handed.issue })
    const next = clearUnswitchedSessions(asked)
    // Trust mode is the one setting `write` keeps from the file rather than from memory. A patch that names it is the
    // owner's signed change (the relay already asked for the passkey on `true`), so its value is written as it stands, in the
    // same shape `talos-app trust off` leaves: on is `true`, off is no key at all.
    try {
      if ('trust_mode' in patch) {
        const { trust_mode: _t, ...rest } = next
        this.write(
          (next.trust_mode === true ? { ...rest, trust_mode: true } : rest) as AgentConfigT,
          true,
          clearedPaths(patch),
        )
      } else this.write(next, false, clearedPaths(patch))
    } catch (e) {
      // the file on disk cannot be read or has too many threads, so nothing was written (see `write`)
      handed.undo()
      return refused({ ok: false, code: 'bad_frame', message: (e as Error).message })
    }
    // The agent has no way to choose a runtime, and its patch carries every thread whole, stored `runtime` included: a key in it says
    // nothing, only a runtime that really changed counts (runtimeSetBy). The app names just the keys the owner set.
    const named = new Set(
      !opts.agent && Array.isArray(patch.threads)
        ? (patch.threads as Array<Record<string, unknown> | null>).flatMap((t) =>
            t && typeof t === 'object' && 'runtime' in t && typeof t.id === 'string' ? [t.id] : [],
          )
        : [],
    )
    this.runtimeSetBy(cur, this.current, (id) => named.has(id))
    return { ok: true, config: this.current }
  }

  /**
   * The Mac's own removal of side chats the owner marked to drop (side-chat-drop.ts): each one is judged again here, as it is now.
   * The id goes into `deleted_threads` as for a thread the owner deleted; no archive in between, so the person has one step less.
   * Returns the ids removed.
   */
  dropThreads(ids: readonly string[]): string[] {
    this.reloadIfChanged()
    const cur = this.config
    const gone = new Set(
      cur.threads.filter((t) => ids.includes(t.id) && t.drops === true && t.parent_id && !t.archived).map((t) => t.id),
    )
    if (gone.size === 0) return []
    const threads = cur.threads.filter((t) => !gone.has(t.id))
    const checked = parseConfig({ ...cur, threads, rev: cur.rev + 1, version: 1 }, this.schema)
    if (!checked.ok) return []
    // the record may not pass what the schema reads (5000): past it a config would not load, so the oldest ids go first
    const kept = withDeletedThreads(cur, checked.config)
    this.write(kept.deleted_threads ? { ...kept, deleted_threads: kept.deleted_threads.slice(-5000) } : kept)
    return [...gone]
  }

  /**
   * `trust_mode` is written only by `talos-app trust` (the Mac's shell) or by a patch that names it (`applyPatch`), never
   * from a stale copy in memory: a write made between that edit and the next reload must not put the old value back, or
   * `trust off` would silently undo itself.
   */
  private write(given: AgentConfigT, fromMemory = false, cleared: ReturnType<typeof clearedPaths> = []) {
    // a removed thread's Always allow rules go with it (always-rules.ts)
    let c = withoutGoneThreadRules(given)
    const raw = readJsonFile(this.path)
    let snoozeOnly = false
    let onDisk: unknown = c // what goes into the file; `this.current` stays what this build reads
    if (existsSync(this.path)) {
      // A file this build cannot read (invalid JSON, or a newer value, an owner typo) is not replaced with
      // the copy in memory: that would erase what the owner has there. The caller gets the error; the file is left alone.
      const readable = raw === undefined ? undefined : parseConfig(raw, this.schema)
      if (!readable?.ok) {
        const why = readable ? readable.message : 'it is not valid JSON'
        this.log?.warn('config.json not written: the file on disk cannot be read, so it was left as it is', {
          path: this.path,
          why,
        })
        throw new Error(
          `config.json was not written: the file on disk cannot be read (${why}); fix or restore it first`,
        )
      }
      // One that reads but is not taken for its number of threads is left alone too: the copy in memory lacks the ones added there.
      const over = this.threadLimit(readable.config)
      if (over) {
        this.log?.warn('config.json not written: the file on disk has too many threads, so it was left as it is', {
          path: this.path,
          why: over,
        })
        throw new Error(
          `config.json was not written: ${over}; take threads out of the file or restore an earlier copy first`,
        )
      }
      if (!fromMemory) {
        const { trust_mode: _t, ...rest } = c
        c = (
          (raw as { trust_mode?: unknown }).trust_mode === true ? { ...rest, trust_mode: true } : rest
        ) as AgentConfigT
      }
      // What this build's schema cannot read (a key an older build does not know, a value that failed its parse) stays in the
      // file as the owner left it, at every depth. A patch that names trust_mode decides it itself.
      onDisk = restoreLosses(c, lossesOf(raw, readable.config), {
        skip: (l) =>
          (fromMemory && l.path.length === 1 && l.path[0] === 'trust_mode') ||
          // a value this write cleared on purpose does not come back, even when it reads as the default it fell back to
          isCleared(cleared, l.path),
        onRestore: (p, restored) => {
          // a high-risk value can come back inside a parent that was restored whole
          const inside = pathsWithin(
            p.filter((x) => x !== '*'),
            restored,
          )
          for (const path of inside)
            if (HIGH_RISK_SETTING_PATHS.includes(path) || path.endsWith('session_opts.mcp_allow'))
              this.log?.warn('config.json: kept a value this build cannot read in a high-risk setting', { path })
        },
      })
      // Pins past the most that are read stay in the file, so an unpin can bring the next one into the list: `current` says what
      // the file now reads as.
      if (c.library_pins)
        c = { ...c, library_pins: LibraryPinList.parse((onDisk as { library_pins?: unknown }).library_pins) }
      // Compare the actual settings, so a save that also changes another setting still keeps the previous file.
      const before = readable.config
      snoozeOnly =
        jcs(before.snoozed ?? null) !== jcs(c.snoozed ?? null) &&
        jcs({ ...before, rev: c.rev, snoozed: c.snoozed }) === jcs(c)
    }
    onDisk = stripRetired(quarantineArchivedSessions(onDisk))
    // the file as it is now becomes a version first; this never throws and never stops the save
    if (!snoozeOnly)
      saveConfigVersion({ configPath: this.path, dir: join(dirname(this.path), 'config-history'), log: this.log })
    recordedWrite(this.path, 'config', () => writeJsonAtomic(this.path, onDisk, 0o600))
    this.current = c
    this.keepSwitch(c)
    this.seenMtime = mtimeMs(this.path)
  }
}

/** Driving mode can't be left on for days: `driving_until` is clamped to now + 12 h. */
function clampDriving(merged: Record<string, unknown>, now: number) {
  const vn = merged.voice_notes as { driving_until?: unknown } | undefined
  if (!vn || typeof vn.driving_until !== 'string') return
  const t = Date.parse(vn.driving_until)
  if (Number.isFinite(t) && t > now + DRIVING_MAX_MS)
    merged.voice_notes = { ...vn, driving_until: new Date(now + DRIVING_MAX_MS).toISOString() }
}
