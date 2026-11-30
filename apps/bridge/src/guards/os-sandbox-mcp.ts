// The MCP file of a locked session (the OS sandbox, guards/os-sandbox.ts). With the lock on, Main and every thread start with
// `--strict-mcp-config` and an MCP file Talos writes itself, in a place a session can neither read nor write (the Talos home's `guards`
// folder): the owner's own servers (user, local, approved project, plugin) and `talos-app`, each one checked by os-sandbox-mcp-harden.ts.
// A server that fails the check is left out and named; the start goes ahead. The start is refused only for a `talos-app` entry that
// is not Talos's own, a file or folder that cannot be written (or has a link in the way), a `.git` pointer that cannot be followed,
// or a config.json that cannot be read (Talos then cannot tell which folders other sessions can write).
//
// Warnings and audit lines name a server and say what kind of thing was wrong, never a command, an argument or an environment value.
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { realFileSync } from '../real-file.ts'
import { claudeJsonHome, ownerMcpCatalog, planWorkerMcp, type WorkerMcpPlan } from '../supervisor/worker-mcp.ts'
import {
  inWritable,
  realName,
  realOf,
  type TrustedBridge,
  talosEntryProblem,
  tempRoots,
  trustedBridge,
} from './os-sandbox-folder.ts'
import { type HardenCtx, launcherText, MCP_CWD, ownerCacheEnv } from './os-sandbox-mcp-harden.ts'

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v)

/** Main's locked MCP file, and the launcher and working folder every locked stdio server runs through (all in the Talos home). */
export const mainMcpPath = (talosHome: string) => join(talosHome, 'guards', 'main-mcp.json')
export const mcpLauncherPath = (talosHome: string) => join(talosHome, 'guards', 'mcp-launch.sh')
/** The temp folder every locked stdio server gets as TMPDIR: Talos's own (0700, in the guards folder), outside every folder a session can write. */
export const mcpTmpPath = (talosHome: string) => join(talosHome, 'guards', 'mcp-tmp')

const kindOf = (p: string): 'link' | 'dir' | 'file' | 'other' | null => {
  try {
    const s = lstatSync(p)
    return s.isSymbolicLink() ? 'link' : s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other'
  } catch {
    return null
  }
}

/**
 * A private file (mode `mode`) written whole and atomically: no link on the way (the folders from `top` down, and the file), the
 * folder made 0700 when it is ours to make, the temp file created exclusively. Throws a plain line naming our own path only.
 */
export function writeLockedFile(file: string, text: string, top: string, mode = 0o600): void {
  const chain: string[] = []
  for (let d = file; d.startsWith(`${top}/`) || d === top; d = dirname(d)) {
    chain.push(d)
    if (d === top) break
  }
  for (const p of chain)
    if (kindOf(p) === 'link') throw new Error(`a link is in the way at ${p}; remove it, then start again`)
  const k = kindOf(file)
  if (k !== null && k !== 'file') throw new Error(`${file} is not a regular file; remove it, then start again`)
  const dir = dirname(file)
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  } catch {
    throw new Error(`cannot make ${dir}`)
  }
  if (kindOf(dir) !== 'dir') throw new Error(`${dir} is not a folder; remove it, then start again`)
  const tmp = join(dir, `.${basename(file)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`)
  try {
    writeFileSync(tmp, text, { mode, flag: 'wx' })
    chmodSync(tmp, mode)
    renameSync(tmp, file)
  } catch {
    try {
      unlinkSync(tmp)
    } catch {}
    throw new Error(`cannot write ${file}`)
  }
}

/** A private folder (0700) made whole: no link on the way (the folders from `top` down, and the folder itself), and nothing but a folder in its place. Throws a plain line naming our own path only. */
export function makeLockedFolder(dir: string, top: string): void {
  for (let d = dir; d.startsWith(`${top}/`) || d === top; d = dirname(d)) {
    if (kindOf(d) === 'link') throw new Error(`a link is in the way at ${d}; remove it, then start again`)
    if (d === top) break
  }
  const k = kindOf(dir)
  if (k !== null && k !== 'dir') throw new Error(`${dir} is not a folder; remove it, then start again`)
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
  } catch {
    throw new Error(`cannot make ${dir}`)
  }
}

/**
 * The folders the owner configured threads to work in (`threads[].session_opts.cwd` of config.json): each one is where another session can
 * write. No config.json is no folders; one that cannot be read or parsed is a `problem` (never read as "no folders": that would let a server
 * sit in a folder another session works in).
 */
export function configuredFolders(talosHome: string): string[] | { problem: string } {
  let text: string
  try {
    text = readFileSync(join(talosHome, 'config.json'), 'utf8')
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? [] : { problem: CONFIG_UNREADABLE }
  }
  try {
    const c = JSON.parse(text) as { threads?: unknown }
    const out: string[] = []
    for (const t of isObject(c) && Array.isArray(c.threads) ? c.threads : []) {
      const cwd = isObject(t) && isObject(t.session_opts) ? t.session_opts.cwd : undefined
      if (typeof cwd === 'string' && isAbsolute(cwd)) out.push(cwd)
    }
    return out
  } catch {
    return { problem: CONFIG_UNREADABLE }
  }
}

const CONFIG_UNREADABLE =
  'config.json cannot be read, so Talos cannot tell which folders other sessions can write and the extra lock cannot start Main; fix config.json, then start again'

export type McpContextInput = {
  talosHome: string
  userHome: string
  /** The session's folder. */
  folder: string
  /** The login environment: `${VAR}`, PATH and the caches come from it. */
  env: Readonly<Record<string, string | undefined>>
  platform?: NodeJS.Platform
  /** The other folders a session can write besides the session's own: the agent folder and every configured thread and lead folder. */
  folders?: readonly string[]
  /** The shared temp folders (default: tempRoots()); a test whose files sit in a temp folder names none. */
  writableRoots?: readonly string[]
}

/**
 * What the checks need, with the working folder and the launcher made (not when `dry`: a dry plan writes nothing and answers as the
 * real one would). The folders a session can write are its own, the agent's, every configured thread's and the temp folders. A line is a refusal.
 */
export function mcpHardenContext(i: McpContextInput, dry = false): { ctx: HardenCtx } | { refusal: string } {
  let home: string
  let folder: string
  try {
    home = realFileSync(i.talosHome)
    folder = realFileSync(i.folder)
  } catch (e) {
    return { refusal: `the extra lock cannot set up its MCP file: ${(e as Error).message}` }
  }
  const real = (p: string) => {
    try {
      return realFileSync(p)
    } catch {
      return realName(p)
    }
  }
  const writable = [...new Set([folder, ...(i.folders ?? []).map(real), ...(i.writableRoots ?? tempRoots())])]
  const launcher = mcpLauncherPath(home)
  if (!dry) {
    try {
      const had = kindOf(launcher) === 'file' ? readFileSync(launcher, 'utf8') : null
      if (had !== launcherText() || (statSync(launcher).mode & 0o777) !== 0o700)
        writeLockedFile(launcher, launcherText(), home, 0o700)
    } catch (e) {
      return { refusal: (e as Error).message }
    }
  }
  const tmp = mcpTmpPath(home)
  if (!dry) {
    try {
      makeLockedFolder(tmp, home)
    } catch (e) {
      return { refusal: (e as Error).message }
    }
  }
  return {
    ctx: {
      writable,
      env: i.env,
      userHome: i.userHome,
      launcher,
      mcpCwd: MCP_CWD,
      caches: ownerCacheEnv(i.env, i.userHome, i.platform ?? process.platform, writable, tmp),
      ...(i.platform ? { platform: i.platform } : {}),
    },
  }
}

/** The `talos-app` check for the agent folder's own entry, as the sandbox's folder check makes it. */
export const talosCheck =
  (agentDir: string, folder: string, talosHome: string, trusted: TrustedBridge | null | undefined) => (entry: Json) =>
    talosEntryProblem(
      join(agentDir, '.mcp.json'),
      entry,
      folder,
      talosHome,
      trusted === undefined ? trustedBridge() : trusted,
    )

// ---- Main ---------------------------------------------------------------------------------------------------------------------

/** The owner line for an --mcp-config file in a folder a session can write: it is not read, whatever it holds. */
const mcpFileLeftOut = (written: string) =>
  `the MCP file ${written} that Main starts with is in a folder a session can write, so its servers are left out; move it outside the session folders, then start again`

/** The files (not inline JSON) Main's own arguments name with `--mcp-config`, from `cwd` and by real path: what a session must not edit. */
export function mcpConfigFiles(args: readonly string[], cwd: string): string[] {
  const end = args.indexOf('--')
  const own = end < 0 ? args.length : end
  const out = new Set<string>()
  const add = (v: string) => {
    if (v.trim().startsWith('{') || v === '') return
    const path = isAbsolute(v) ? v : join(cwd, v)
    out.add(path)
    out.add(realOf(path))
  }
  for (let k = 0; k < own; k++) {
    const a = args[k] as string
    if (a.startsWith('--mcp-config=')) add(a.slice('--mcp-config='.length))
    else if (a === '--mcp-config')
      while (k + 1 < own && !(args[k + 1] as string).startsWith('-')) add(args[++k] as string)
  }
  return [...out]
}

/**
 * The servers an owner's own `--mcp-config` (before `--`) names, and the arguments without those flags and `--strict-mcp-config`.
 * `writable` (the folders a session can write): a file whose real path (after links) is under one is not read, and says so, because a
 * session could have written what it holds.
 */
export function foldMcpFlags(
  args: readonly string[],
  cwd: string,
  read: (p: string) => string | null,
  writable: readonly string[] = [],
  platform?: NodeJS.Platform,
): { args: string[]; extra: Map<string, Json>; warnings: string[] } {
  const out: string[] = []
  const extra = new Map<string, Json>()
  const warnings: string[] = []
  const end = args.indexOf('--')
  const own = end < 0 ? args.length : end
  const take = (v: string) => {
    const inline = v.trim().startsWith('{')
    const path = isAbsolute(v) ? v : join(cwd, v)
    // the file is read by the real path that was judged, never by the name as written (a link a session re-points between the two); a name
    // that does not lead to a file yet (a link to a file a session can make later) is not read at all
    let real: string | null = null
    if (!inline) {
      try {
        real = realFileSync(path)
      } catch {}
      if (inWritable(real ?? path, writable, platform)) {
        warnings.push(mcpFileLeftOut(v))
        return
      }
    }
    const text = inline ? v : real === null ? null : read(real)
    let parsed: unknown
    try {
      parsed = text === null ? null : JSON.parse(text)
    } catch {
      parsed = null
    }
    if (!isObject(parsed)) {
      warnings.push('an --mcp-config in the launch arguments could not be read, so its servers are left out')
      return
    }
    const table = isObject(parsed.mcpServers) ? parsed.mcpServers : parsed
    for (const [n, d] of Object.entries(table)) if (isObject(d) && d.type !== 'sdk') extra.set(n, d)
  }
  let folded = false
  for (let k = 0; k < args.length; k++) {
    const a = args[k] as string
    if (k >= own) {
      out.push(a)
      continue
    }
    if (a === '--strict-mcp-config') {
      folded = true
      continue
    }
    if (a.startsWith('--mcp-config=')) {
      take(a.slice('--mcp-config='.length))
      folded = true
      continue
    }
    if (a === '--mcp-config') {
      folded = true
      while (k + 1 < own && !(args[k + 1] as string).startsWith('-')) take(args[++k] as string)
      continue
    }
    out.push(a)
  }
  if (folded)
    warnings.push("the launch arguments' --mcp-config and --strict-mcp-config were folded into Talos's own MCP file")
  return { args: out, extra, warnings }
}

/** The folders a session can write, as the plan judges them (Main's own, every configured thread's, the temp folders). Empty when they cannot be known: the plan then refuses the start. */
export function mcpWritableRoots(i: McpContextInput): readonly string[] {
  const others = i.folders ?? configuredFolders(i.talosHome)
  const c = mcpHardenContext({ ...i, folders: 'problem' in others ? [] : others }, true)
  return 'refusal' in c ? [] : c.ctx.writable
}

export type SessionMcpPlan = {
  configPath: string
  configJSON: string
  allowed: string[]
  /** Servers left out of the file, by name, with what kind of thing was wrong. */
  leftOut: Array<{ name: string; why: string }>
}

/** Main's locked MCP file for the agent folder: every server the owner has there, checked. A line is a refusal. */
export function planSessionMcp(
  i: McpContextInput & {
    claudeDir: string
    trusted?: TrustedBridge | null
    managedDir?: string
    extra?: ReadonlyMap<string, Json>
  },
  dry = false,
): { refusal: string } | { plan: SessionMcpPlan } {
  // every folder another session can write: the configured threads' (the agent folder is the session's own here)
  const others = i.folders ?? configuredFolders(i.talosHome)
  if ('problem' in others) return { refusal: others.problem }
  const c = mcpHardenContext({ ...i, folders: others }, dry)
  if ('refusal' in c) return c
  const configHome = claudeJsonHome(i.env as Record<string, string | undefined>, i.userHome, i.claudeDir)
  const catalog = ownerMcpCatalog({
    cwd: i.folder,
    home: configHome,
    claudeDir: i.claudeDir,
    loadsProject: true,
    ...(i.managedDir ? { managedDir: i.managedDir } : {}),
    ...(i.extra ? { extra: i.extra } : {}),
    writable: c.ctx.writable,
  })
  if ('problem' in catalog) return { refusal: catalog.problem }
  const plan: WorkerMcpPlan | null = planWorkerMcp({
    allow: 'all',
    lock: {
      ctx: c.ctx,
      catalog,
      configPath: mainMcpPath(i.talosHome),
      optionalTalos: true,
      talosEntryProblem: talosCheck(i.folder, i.folder, i.talosHome, i.trusted),
    },
    agentDir: i.folder,
    cwd: i.folder,
    home: configHome,
    claudeDir: i.claudeDir,
    talosHome: i.talosHome,
    threadId: 'main',
  })
  if (!plan) return { refusal: 'the extra lock cannot plan its MCP file' }
  if (plan.fatal) return { refusal: plan.fatal }
  return {
    plan: {
      configPath: plan.configPath,
      configJSON: plan.configJSON,
      allowed: plan.allowed,
      leftOut: plan.leftOut ?? [],
    },
  }
}

/**
 * The last check before a session starts: the locked file is still one regular file with one name and exactly the bytes that were
 * planned, and so is the launcher. A plain line refuses the start.
 */
export const mcpRecheck =
  (file: string, bytes: string, launcher: string): (() => string | null) =>
  () => {
    for (const [p, want] of [
      [file, bytes],
      [launcher, launcherText()],
    ] as const) {
      try {
        const st = lstatSync(p)
        if (!st.isFile()) return `${p} is not a regular file; remove it, then start again`
        if (st.nlink !== 1)
          return `${p} has another name on this disk (a hard link); remove the other link, then start again`
        if (readFileSync(p, 'utf8') !== want) return `${p} changed after it was written; start again`
      } catch {
        return `${p} cannot be read; start again`
      }
    }
    return null
  }
