// memory.folders / memory.roots_set (frames-memory-roots.ts): the owner picks, in Settings, which folders of the agent folder
// the Memory screen's Notes show (owner, 2026-11-15). The same memory.json `talos-app memory init` writes, built the same way.
// Every name the phone sends is checked against this Mac's own listing of the agent folder before it is used: a name is never
// joined onto a path first, so "..", "/" or a look-alike cannot reach outside it. The agent folder's path never leaves the Mac.
// A save also turns Memory browsing on (the phone's settings switch can still only turn it off: config.patch is not used).
import { realpathSync, statSync } from 'node:fs'
import {
  MEMORY_FOLDER_NOTES_MAX,
  MEMORY_FOLDERS_LIST_MAX,
  MEMORY_ROOTS_MAX,
  MEMORY_ROOTS_WORDING,
  type MemoryFoldersResultFrame,
  type MemoryIndexInfoT,
} from '@talos-app/protocol'
import type { z } from 'zod'
import type { BridgeContext } from '../context.ts'
import { configSyncFrame } from '../frames-out.ts'
import { agentDirFromEnv } from '../last-good.ts'
import { slug, subdirs, survey } from './cli.ts'
import {
  DEFAULT_INCLUDE,
  DEFAULT_MAX_FILE_KB,
  loadMemoryConfig,
  type MemoryConfig,
  type MemoryRootCfg,
  parseMemoryConfig,
  writeMemoryConfig,
} from './config.ts'
import { refreshIndex } from './reflex.ts'
import { MemoryScope } from './scope.ts'

type Body = Omit<z.infer<typeof MemoryFoldersResultFrame>, 'v' | 'id' | 'ts' | 'type' | 'request_id'>

export type MemoryRootsDeps = {
  home: string
  /** The agent folder when memory.json does not name one yet (TALOS_AGENT_DIR). */
  agentDir: () => string | undefined
  /** Turns the app's Memory switch on (config.json memory_browser), and syncs the apps. */
  switchOn: () => Promise<void> | void
  /** The app's Memory switch now. */
  switchIsOn: () => boolean
  /** Brings the list of notes in line and says its state; undefined when no lookup is expected. */
  index?: () => MemoryIndexInfoT | undefined
}

const realDir = (p: string | undefined): string | null => {
  if (!p) return null
  try {
    const r = realpathSync(p)
    return statSync(r).isDirectory() ? r : null
  } catch {
    return null
  }
}

/** A root the picker manages: a plain top-level folder, by name (a backslash is a separator only on Windows). Anything else in memory.json (a nested path, `.`) is kept as
 * it is on every save and never shown as picked. */
const plain = (path: string) =>
  path !== '' && path !== '.' && path !== '..' && !(process.platform === 'win32' ? /[/\\]/ : /\//).test(path)

export class MemoryRoots {
  readonly available = true
  constructor(private readonly d: MemoryRootsDeps) {}

  /**
   * memory.json now, or null when there is none; `broken` when there is one that does not parse (it is never overwritten
   * then: the owner fixes it at the Mac). The agent folder must pass the same checks a save would (not home, not the app
   * folder), or there is nothing to list.
   */
  private current(): { cfg: MemoryConfig | null; agentDir: string | null; broken: boolean } {
    const r = loadMemoryConfig(this.d.home)
    if (r.ok) return { cfg: r.config, agentDir: realDir(r.config.agent_dir), broken: false }
    if (!('missing' in r && r.missing)) return { cfg: null, agentDir: null, broken: true }
    const dir = realDir(this.d.agentDir())
    if (!dir) return { cfg: null, agentDir: null, broken: false }
    const ok = parseMemoryConfig({ version: 1, enabled: false, agent_dir: dir, roots: [] }, this.d.home).ok
    return { cfg: null, agentDir: ok ? dir : null, broken: false }
  }

  /** Visible notes in one folder, counted up to MEMORY_FOLDER_NOTES_MAX (a quick walk: the list runs on the read queue). */
  private count(agentDir: string, name: string, was?: MemoryRootCfg): number {
    const scope = new MemoryScope({
      version: 1,
      enabled: true,
      agent_dir: agentDir,
      roots: [
        { id: 'x', label: 'x', path: name, include: was?.include ?? DEFAULT_INCLUDE, exclude: was?.exclude ?? [] },
      ],
      max_file_kb: DEFAULT_MAX_FILE_KB,
    })
    const root = scope.roots[0]
    return root ? scope.walk(root, MEMORY_FOLDER_NOTES_MAX).files.length : 0
  }

  /** The folders the picker lists: those already picked first, so a pick is never pushed past the cap, then the rest, by name. */
  private shown(agentDir: string, cfg: MemoryConfig | null): string[] {
    const all = subdirs(agentDir, '')
    const picked = new Set((cfg?.roots ?? []).filter((r) => plain(r.path)).map((r) => r.path))
    const first = all.filter((n) => picked.has(n))
    const rest = all.filter((n) => !picked.has(n))
    return [...first, ...rest.slice(0, Math.max(0, MEMORY_FOLDERS_LIST_MAX - first.length))].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    )
  }

  private body(
    cur: { cfg: MemoryConfig | null; agentDir: string | null; broken: boolean },
    extra: Partial<Body> = {},
  ): Body {
    const { cfg, agentDir, broken } = cur
    const names = agentDir ? this.shown(agentDir, cfg) : []
    const listed = new Set(names)
    // picked: the plain top-level roots that are in the list (a link, a nested path or `.` is kept but never shown)
    const chosen = (cfg?.pointers === false ? [] : (cfg?.roots ?? []))
      .map((r) => r.path)
      .filter((p) => plain(p) && listed.has(p))
    const index = this.d.index?.()
    return {
      folders: names.map((name) => ({
        name,
        // a folder already picked is counted by its saved include and exclude globs, a new one by the defaults
        notes: this.count(
          agentDir as string,
          name,
          (cfg?.roots ?? []).find((r) => plain(r.path) && r.path === name),
        ),
      })),
      chosen: chosen.slice(0, MEMORY_ROOTS_MAX),
      enabled: Boolean(cfg?.enabled && this.d.switchIsOn()),
      ...(index ? { index } : {}),
      ...(broken ? { error: MEMORY_ROOTS_WORDING.broken } : agentDir ? {} : { error: MEMORY_ROOTS_WORDING.notSetUp }),
      ...extra,
    }
  }

  list(): Body {
    return this.body(this.current())
  }

  /** Signature, freshness and replay are the read queue's (inbound-reads.ts onReadFrame). */
  async set(names: readonly string[]): Promise<Body> {
    const cur = this.current()
    const { cfg, agentDir, broken } = cur
    if (broken) return this.body(cur)
    if (!agentDir) return this.body(cur, { error: MEMORY_ROOTS_WORDING.notSetUp })
    // exact entries of this Mac's own listing, nothing else
    const listed = new Set(subdirs(agentDir, ''))
    const shown = new Set(this.shown(agentDir, cfg))
    const wanted = [...new Set(names)]
    if (wanted.length > MEMORY_ROOTS_MAX || wanted.some((n) => !listed.has(n)))
      return this.body(cur, { error: MEMORY_ROOTS_WORDING.unknown })
    // roots the picker does not manage stay exactly as they are, and so does a folder that is away: its excludes hide notes once it is back
    const before = cfg?.roots ?? []
    const untouched = before.filter((r) => !(plain(r.path) && shown.has(r.path)))
    const kept = new Map<string, MemoryRootCfg[]>()
    for (const r of before) if (plain(r.path)) kept.set(r.path, [...(kept.get(r.path) ?? []), r])
    const taken = new Set(untouched.map((r) => r.id))
    const picked: MemoryRootCfg[] = wanted.flatMap((name) => {
      const was = kept.get(name)
      if (was?.length) {
        for (const w of was) taken.add(w.id)
        return was
      }
      return [{ id: '', label: name.slice(0, 40), path: name, include: DEFAULT_INCLUDE, exclude: [] }]
    })
    for (const r of picked) if (!r.id) r.id = slug(r.path, taken)
    const roots = [...untouched, ...picked]
    if (roots.length > MEMORY_ROOTS_MAX) return this.body(cur, { error: MEMORY_ROOTS_WORDING.saveFailed })
    const next: MemoryConfig = {
      version: 1,
      enabled: picked.length > 0 || untouched.length > 0,
      agent_dir: agentDir,
      roots,
      max_file_kb: cfg?.max_file_kb ?? DEFAULT_MAX_FILE_KB,
    }
    const parsed = parseMemoryConfig(next, this.d.home, true)
    if (!parsed.ok) return this.body(cur, { error: MEMORY_ROOTS_WORDING.saveFailed })
    try {
      writeMemoryConfig(this.d.home, parsed.config)
    } catch {
      return this.body(cur, { error: MEMORY_ROOTS_WORDING.saveFailed })
    }
    if (picked.length > 0) await this.d.switchOn()
    return this.body({ cfg: parsed.config, agentDir, broken: false }, { saved: true })
  }
}

/** The live wiring: the app home, the agent folder (a test's, else TALOS_AGENT_DIR), and the config.json switch (synced to
 * the apps when it changes). */
export function memoryRootsFor(ctx: BridgeContext, agentDir?: string): MemoryRoots {
  return new MemoryRoots({
    home: ctx.env.home,
    agentDir: () => agentDir ?? agentDirFromEnv(process.env),
    switchIsOn: () => ctx.config.config.memory_browser,
    index: () => refreshIndex(ctx),
    switchOn: async () => {
      if (ctx.config.config.memory_browser) return
      const after = ctx.config.update((c) => ({ ...c, memory_browser: true }))
      await ctx.transport
        .sendDurable(configSyncFrame(ctx.clock.now(), after))
        .then(() => ctx.config.markSynced(after))
        .catch((e) => ctx.log.warn('config.sync not sent', { error: (e as Error).message }))
    },
  })
}
