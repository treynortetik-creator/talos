// A thread session's MCP plan with the extra lock on (the OS sandbox, guards/os-sandbox-mcp.ts): Talos writes the file, hardened, into
// the Talos home's `guards` folder, whether or not the thread has an MCP list. With a list, only its servers go in; with none, every
// server the owner has for the thread's folder (and no deny rule with it: worker-mcp-spec.ts).
import { readFileSync, rmSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { lockedWorkerMcpConfigPath, workerMcpConfigPath } from '@talos-app/protocol'
import { splitLine } from '../guards/command-line.ts'
import { inWritable, realOf, type TrustedBridge, under } from '../guards/os-sandbox-folder.ts'
import { mainMcpPath, mcpHardenContext, talosCheck, writeLockedFile } from '../guards/os-sandbox-mcp.ts'
import { pythonModule, wordPath } from '../guards/os-sandbox-mcp-harden.ts'
import { ownerMcpCatalog, planWorkerMcp, type WorkerMcpPlan } from './worker-mcp.ts'

export type LockedMcpInputs = {
  talosHome: string
  userHome: string
  agentDir: string
  claudeDir: string
  /** Where Claude Code reads its global config from. */
  configHome: string
  managedDir?: string
  /** Every configured thread and lead folder: where another session can write. The agent folder is added here. */
  folders?: readonly string[]
  writableRoots?: readonly string[]
  platform?: NodeJS.Platform
  /** What Talos recorded about its bridge (default: this process's own). */
  trusted?: TrustedBridge | null
}

const isTable = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

/** What another live session is planned to run: its locked file, read from the Talos home (Main's, and each configured thread's). */
function liveSessions(talosHome: string, except: string): Array<{ who: string; file: string }> | { problem: string } {
  const out = [{ who: 'Main', file: mainMcpPath(talosHome) }]
  let text: string
  try {
    text = readFileSync(join(talosHome, 'config.json'), 'utf8')
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? out : { problem: THREADS_UNKNOWN }
  }
  try {
    const c = JSON.parse(text) as { threads?: unknown }
    for (const t of Array.isArray(c.threads) ? c.threads : []) {
      const id = (t as { id?: unknown } | null)?.id
      if (typeof id === 'string' && id !== except && /^[A-Za-z0-9_-]{1,64}$/.test(id))
        out.push({ who: `thread ${id}`, file: lockedWorkerMcpConfigPath(talosHome, id) })
    }
  } catch {
    return { problem: THREADS_UNKNOWN }
  }
  return out
}

const THREADS_UNKNOWN =
  'config.json cannot be read, so Talos cannot tell which sessions are running and the extra lock cannot start this thread; fix config.json, then start again'

/**
 * The paths a planned server runs, resolved as the path rule resolves them (wordPath): its program and the value of each argument that names a path,
 * a relative one read from "/" (where the launcher starts the program); or the words of its headersHelper. `tops`: the top folder of a python `-m`
 * module, which is read from "/" too (`-m opt.tools.server` runs code under /opt). Null: its headersHelper is a line Talos did not write (splitLine).
 */
function plannedPaths(def: Record<string, unknown>, userHome: string): { paths: string[]; tops: string[] } | null {
  const stdio = typeof def.command === 'string'
  const line = stdio || typeof def.headersHelper !== 'string' ? [] : splitLine(def.headersHelper)
  if (line === null) return null // a line Talos did not write: it cannot be judged, so the caller refuses
  const words = (stdio ? [...(Array.isArray(def.args) ? def.args.slice(2) : [])] : line).filter(
    (w): w is string => typeof w === 'string',
  )
  const paths: string[] = []
  for (const w of words) {
    const p = wordPath(w, userHome)
    if (p !== null && p.includes('/')) paths.push(isAbsolute(p) ? p : `/${p}`)
  }
  const module = /^python[\d.]*$/.test(basename(words[0] ?? '')) ? pythonModule(words.slice(1)) : null
  return { paths, tops: module ? [`/${module.split('.')[0]}`] : [] }
}

/**
 * A thread folder added after other sessions started: a server another live session is planned to run (Main's file, and the files of the
 * configured threads) that sits inside a folder this thread can write would be code this thread could change. A plain line naming the
 * server and the session, never a command; null when none does.
 */
function liveClash(talosHome: string, threadId: string, writable: readonly string[], userHome: string): string | null {
  const live = liveSessions(talosHome, threadId)
  if ('problem' in live) return live.problem
  for (const { who, file } of live) {
    let servers: Record<string, unknown>
    try {
      const root: unknown = JSON.parse(readFileSync(file, 'utf8'))
      if (!isTable(root)) throw new Error('not a table')
      const listed = root.mcpServers
      if (listed !== undefined && !isTable(listed)) throw new Error('not a table')
      servers = (listed ?? {}) as Record<string, unknown>
    } catch (e) {
      // a file that vanished between the listing and now (its session ended) is not running anything; one that is there but cannot be read or parsed
      // cannot be judged, so the thread is refused
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue
      return `the locked MCP file that ${who} runs cannot be read, so Talos cannot tell what it runs and the extra lock cannot start this thread; fix or remove that file, then start again`
    }
    for (const [name, def] of Object.entries(servers)) {
      if (name === 'talos-app' || def === null || typeof def !== 'object') continue
      // the path and its parent folder, by real path (a link into the folder counts, though the file is not there yet); a module's top folder
      // clashes when it holds a folder this thread can write
      const planned = plannedPaths(def as Record<string, unknown>, userHome)
      if (planned === null)
        return `the MCP server ${name} that ${who} runs has a command line Talos cannot read, so Talos cannot tell whether it is inside a folder this thread can write; fix or remove that server, then start again`
      if (
        planned.paths.some((p) => inWritable(p, writable) || inWritable(dirname(p), writable)) ||
        planned.tops.some((t) => writable.some((w) => under(realOf(w), t)))
      )
        return `the MCP server ${name} that ${who} runs is inside a folder this thread can write; move the thread's folder or that server, then start again`
    }
  }
  return null
}

/** The locked plan for one start: a refusal line, or the plan. `allow` undefined: the thread has no list. */
export function lockedThreadMcp(
  i: LockedMcpInputs,
  o: {
    threadId: string
    allow: readonly string[] | undefined
    baseEnv: Record<string, string>
    folder: string
    loadsProject: boolean
    dry: boolean
    /** The thread's own plugins (installed ones), counted as switched on for this thread. */
    ownPlugins?: readonly string[]
    /** The file holds talos-app alone: a start that leaves the user servers out (worker-mcp.ts `onlyTalos`). Its own bytes, rechecked at the start. */
    onlyTalos?: boolean
    omit?: readonly string[]
  },
): { refusal: string } | { mcp: WorkerMcpPlan } {
  const c = mcpHardenContext(
    {
      talosHome: i.talosHome,
      userHome: i.userHome,
      folder: o.folder,
      folders: [i.agentDir, ...(i.folders ?? [])],
      env: o.baseEnv,
      ...(i.writableRoots ? { writableRoots: i.writableRoots } : {}),
      ...(i.platform ? { platform: i.platform } : {}),
    },
    o.dry,
  )
  if ('refusal' in c) return c
  const clash = liveClash(i.talosHome, o.threadId, c.ctx.writable, i.userHome)
  if (clash) return { refusal: clash }
  const catalog = ownerMcpCatalog({
    cwd: o.folder,
    home: i.configHome,
    claudeDir: i.claudeDir,
    loadsProject: o.loadsProject,
    ...(i.managedDir ? { managedDir: i.managedDir } : {}),
    writable: c.ctx.writable,
    ...(o.ownPlugins ? { also: o.ownPlugins } : {}),
  })
  if ('problem' in catalog) return { refusal: catalog.problem }
  const mcp = planWorkerMcp({
    allow: o.allow ?? 'all',
    lock: {
      ctx: c.ctx,
      catalog,
      configPath: lockedWorkerMcpConfigPath(i.talosHome, o.threadId),
      talosEntryProblem: talosCheck(i.agentDir, o.folder, i.talosHome, i.trusted),
    },
    agentDir: i.agentDir,
    cwd: o.folder,
    home: i.configHome,
    claudeDir: i.claudeDir,
    talosHome: i.talosHome,
    threadId: o.threadId,
    ...(o.ownPlugins ? { ownPlugins: o.ownPlugins } : {}),
    ...(o.onlyTalos ? { onlyTalos: true } : {}),
    ...(o.omit ? { omit: o.omit } : {}),
  })
  if (!mcp) return { refusal: "the MCP list needs a talos-app server in the agent folder's .mcp.json" }
  return mcp.fatal ? { refusal: mcp.fatal } : { mcp }
}

/** Writes the locked file (no link on the way), and removes the readable copy an earlier start without the lock may have left: it holds credentials. */
export const writeLockedMcp = (mcp: WorkerMcpPlan, talosHome: string, threadId: string): void => {
  writeLockedFile(mcp.configPath, mcp.configJSON, talosHome)
  rmSync(workerMcpConfigPath(talosHome, threadId), { force: true })
}
