// Main's one `--settings` (Claude Code reads one): the optional guards and Claude Code's own computer use turned off (Talos's screen
// tools replace it), for every Main launch the bridge makes. The TypeScript twin of TalosDesktopCore GuardsSettings.applyingToMain;
// the words and the order are the same. The flag goes first, so the owner's trailing `--` and prompt stay last. The owner's own
// `--settings` stays in place: the deny rides beside it as `--disallowedTools` (review R2-4), and the guards
// stay off for that launch, as before, with a warning. The owner's file is never read or copied.

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { MCP_ALWAYS_DENIED } from '@talos-app/protocol'
import { alwaysAllowRules } from '../always-rules.ts'
import { writeFileAtomic } from '../fsutil.ts'
import { readMcpOff, withMcpOff } from '../mcp-off.ts'
import { NYX_DENY, NYX_MAIN_FILE, NYX_SERVER, nyxEntry } from '../nyx-agents/entry.ts'
import { isApproved } from '../nyx-agents/files.ts'
import { claudeJsonHome } from '../supervisor/worker-mcp.ts'
import { settingsFileRules } from '../supervisor/worker-policy.ts'
import { QUIET_NOTICE_SETTINGS } from '../supervisor/worker-quiet-settings.ts'
import { homeFor } from '../test-run.ts'
import { isOwnCheck } from './install.ts'
import {
  type OsSandboxPieces,
  osSandboxRecheck,
  prepareOsSandbox,
  readOsSandboxSwitch,
  SWITCH_UNREADABLE_NOTE,
  withOsSandbox,
} from './os-sandbox.ts'
import { lockedAlwaysRules, PATH_EDIT_OFF_LINE } from './os-sandbox-folder.ts'
import {
  foldMcpFlags,
  mcpConfigFiles,
  mcpLauncherPath,
  mcpRecheck,
  mcpWritableRoots,
  planSessionMcp,
  writeLockedFile,
} from './os-sandbox-mcp.ts'
import { supervisorDenyRules } from './rules.ts'

type Json = Record<string, unknown>

export const MAIN_LAUNCH_NOT_DENIED = "Claude Code's own computer use is NOT turned off for main"
export const guardsFile = (talosHome: string) => join(talosHome, 'guards', 'settings.json')
export const mainLaunchPath = (talosHome: string) => join(talosHome, 'guards', 'main-launch.json')
/** The deny as command-line permission rules: Claude Code adds them to every settings source, and `mcp__<server>` covers every
 * tool of that server and takes them out of the agent's context. */
export const DISALLOWED_TOOLS_ARGS = ['--disallowedTools', ...MCP_ALWAYS_DENIED.map((n) => `mcp__${n}`)]

/**
 * A test seam: the folders besides the session's that a session can write, for a launch whose caller gives none (the supervisor's and
 * `talos-app start`'s). Unset (production): the shared temp folders. A test whose Talos home sits in a temp folder sets `[]`.
 */
export const launchDefaults: { writableRoots?: readonly string[] } = {}

export type LaunchIo = {
  cwd?: string
  /** Claude Code's config folder (default CLAUDE_CONFIG_DIR, else `~/.claude`), whose user settings are checked for sandbox keys. */
  claudeDir?: string
  /** The owner's home (default: this user's), for his own git excludes. */
  userHome?: string
  /** The owner's own git excludes entries (default: read from his global git excludes file). */
  ownerExcludes?: (userHome: string) => string[]
  /** The login environment Main runs in (default: this process's): `${VAR}` in the owner's MCP servers is filled in from it. */
  env?: Readonly<Record<string, string | undefined>>
  /** The folders besides the session's that a session can write (default: the shared temp folders); tests whose kit sits in a temp folder pass []. */
  writableRoots?: readonly string[]
  read?: (path: string) => string | null
  write?: (path: string, data: string) => void
}

const object = (text: string | null): Json | null => {
  if (text === null) return null
  try {
    const v = JSON.parse(text) as unknown
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : null
  } catch {
    return null
  }
}

/** A rule string that reads back as itself on Claude Code's command line: `Tool(content)` with no other bracket in the content. */
export const flagSafeRule = (rule: string): boolean => {
  const open = rule.indexOf('(')
  if (open < 0) return false
  const content = rule.slice(open + 1, -1)
  return rule.endsWith(')') && !/[()]/.test(content)
}

/** `settings` with every always-denied server in `deniedMcpServers`, and the servers the owner switched off (`off`, mcp-off.ts): a union, what was there stays. */
export function denyingComputerUse(settings: Json, off: readonly string[] = []): Json {
  const denied = Array.isArray(settings.deniedMcpServers) ? [...(settings.deniedMcpServers as unknown[])] : []
  for (const n of MCP_ALWAYS_DENIED)
    if (!denied.some((d) => (d as { serverName?: unknown } | null)?.serverName === n)) denied.push({ serverName: n })
  return { ...settings, deniedMcpServers: withMcpOff(denied, off) }
}

/**
 * `settings` with Claude Code's harmless one-time notices turned off (issue 1439, as for a thread session: QUIET_NOTICE_SETTINGS), each key only
 * when the settings do not already say something for it, so a value in the guards file stays. Main's own `--settings` (the owner's) is never
 * touched. The fullscreen-renderer offer that stopped Main is `tui`; the one that still shows is answered "Not now" by the Mac (QuietNotice).
 */
export function quietingNotices(settings: Json, ownerSet: ReadonlySet<string> = new Set()): Json {
  const out: Json = { ...settings }
  for (const [k, v] of Object.entries(QUIET_NOTICE_SETTINGS)) if (!(k in out) && !ownerSet.has(k)) out[k] = v
  return out
}

/**
 * The quiet keys the owner's own user settings (`<Claude Code's config folder>/settings.json`) already set. `--settings` outranks that file, so
 * a key written here would silently replace the owner's choice on Main, his interactive session. Read only; a missing or unreadable file sets none.
 */
export function ownerQuietKeys(read: (path: string) => string | null, claudeDir: string): Set<string> {
  const o = object(read(join(claudeDir, 'settings.json')))
  return new Set(o ? Object.keys(QUIET_NOTICE_SETTINGS).filter((k) => k in o) : [])
}

/** `settings` with the stored Always allow rules of Main added to `permissions.allow` (a union); the settings as they were when there are none. */
export function allowingStored(settings: Json, rules: readonly string[]): Json {
  if (rules.length === 0) return settings
  const perms = (
    typeof settings.permissions === 'object' && settings.permissions !== null ? settings.permissions : {}
  ) as Json
  const had = Array.isArray(perms.allow) ? (perms.allow as unknown[]) : []
  return { ...settings, permissions: { ...perms, allow: [...had, ...rules.filter((r) => !had.includes(r))] } }
}

const sorted = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(sorted)
    : typeof v === 'object' && v !== null
      ? Object.fromEntries(
          Object.keys(v as Json)
            .sort()
            .map((k) => [k, sorted((v as Json)[k])]),
        )
      : v

/**
 * With the lock on, Main's file tools may not edit the files the lock reads the owner's servers from: Claude Code's global config
 * (`.claude.json`, or the older `.config.json`) and the user settings. A server added there would be read at the next start (and checked,
 * but the owner did not add it).
 */
export function lockedMainDenyRules(
  userHome: string,
  claudeDir: string,
  configHome: string,
  mcpFiles: readonly string[] = [],
): string[] {
  const files = new Set([
    ...mcpFiles,
    join(configHome, '.claude.json'),
    join(userHome, '.claude.json'),
    join(claudeDir, '.config.json'),
    join(userHome, '.claude', '.config.json'),
    join(claudeDir, 'settings.json'),
    join(userHome, '.claude', 'settings.json'),
  ])
  return settingsFileRules([], [], [...files]).deny
}

/** `recheck`: set when the OS sandbox is applied to this launch; run it right before the process starts (a line refuses the start). */
export type MainLaunch = {
  args: string[]
  warnings: string[]
  refusal?: string
  recheck?: () => string | null
  /** The plain line for the owner when config.json could not be read and the lock was therefore kept on (it was on at the last good reading) (audit it, tell the owner). */
  note?: string
  /** Plain lines for the owner, told once per run (launch-notes.ts sayLaunch). */
  once?: string[]
  /** The lock is on but not applied to this launch (the owner's own `--settings`). */
  unlocked?: true
  /** config.json could not be read: why, and which way the lock was kept (audited either way; only a lock kept on has a `note`). */
  unreadable?: { why: string; keptOn: boolean }
  /** With the lock on: what Talos's own MCP file for Main holds. `leftOut`: names of servers that did not pass the check (never a command or a value); `left`: the same servers with the plain reason each was left out. */
  mcp?: { leftOut: string[]; left: Array<{ name: string; why: string }>; notes: string[] }
  /** The lock is on, but that could not be written down as the last good reading: a later damaged config.json would read as off (audit it). */
  notRecorded?: true
}

/** The words that say why the extra lock is not on for a launch that has the switch on. */
const SANDBOX_NOT_ON = 'the extra lock on protected files (OS sandbox) is NOT active'

/** `--mcp-config=<file>` for Main's Nyx entry (written fresh), or nothing when Main is not approved for Nyx or the file cannot be written. */
function nyxMainFlags(talosHome: string, write: (p: string, d: string) => void): string[] {
  const entry = nyxEntry({ talosHome, agent: 'main' })
  if (!entry) return []
  const file = join(talosHome, 'guards', NYX_MAIN_FILE)
  try {
    write(file, JSON.stringify({ mcpServers: { [NYX_SERVER]: entry } }))
    return [`--mcp-config=${file}`]
  } catch {
    return []
  }
}

export function mainLaunchArgs(args: string[], talosHome: string, given: LaunchIo = {}): MainLaunch {
  const io: LaunchIo =
    launchDefaults.writableRoots && !given.writableRoots
      ? { ...given, writableRoots: launchDefaults.writableRoots }
      : given
  const read =
    io.read ??
    ((p: string) => {
      try {
        return existsSync(p) ? readFileSync(p, 'utf8') : null
      } catch {
        return null
      }
    })
  const write = io.write ?? ((p: string, d: string) => writeFileAtomic(p, d, 0o600))
  const owned = ownerQuietKeys(
    read,
    io.claudeDir ?? (io.env ?? process.env).CLAUDE_CONFIG_DIR ?? join(homeFor('Claude folder', io.userHome), '.claude'),
  )
  const file = guardsFile(talosHome)
  const launch = mainLaunchPath(talosHome)
  const guards = read(file)
  // the servers the owner switched off with /mcp disable stay off after a restart (a bad file denies nothing extra)
  const mcpOff = readMcpOff(talosHome)
  // Main's stored Always allow rules (scope `main`), read now; Claude Code's own engine decides what each one covers
  const alwaysAll = alwaysAllowRules(talosHome, 'main', io.read)
  // on the command line a single-`/` file rule means the project, as Claude Code reads a session's rule: those go in there too
  const alwaysFlagsAll = alwaysAllowRules(talosHome, 'main', io.read, undefined, 'flags')
  // as flags, where the owner's own settings (or an unreadable guards file) leave no file of ours to write them into. Claude Code's
  // flag parser ends a rule at the first `)` and ignores backslashes, then splits on spaces and commas, so a rule whose content holds a
  // bracket could become a bare tool allow the owner never signed: such a rule is left out here (that session asks for it instead)
  // only the owner's flags count: past the first `--` every word is the prompt (review R3-4)
  const end = args.indexOf('--')
  const i = args.findIndex((a, n) => (end < 0 || n < end) && (a === '--settings' || a.startsWith('--settings=')))
  // the opt-in OS sandbox (os-sandbox.ts): only when the switch is on, and then the preflight may refuse the launch
  let note: string | undefined
  let unreadable: MainLaunch['unreadable']
  let notRecorded = false
  const sandboxOn = readOsSandboxSwitch(
    talosHome,
    io.read,
    (why, keptOn) => {
      unreadable = { why, keptOn }
      if (keptOn) note = SWITCH_UNREADABLE_NOTE
    },
    () => {
      notRecorded = true
    },
  )
  // with the lock on (and Main launched with it: not with the owner's own `--settings`), an edit rule that names a path is not passed on:
  // it would make that path a sandbox write root
  const locked = sandboxOn && i < 0
  const flagSafe = alwaysFlagsAll.filter(flagSafeRule)
  const allowFlags = flagSafe.length > 0 ? ['--allowedTools', ...flagSafe] : []
  const always = lockedAlwaysRules(alwaysAll, locked)
  const pathRulesOff = always.length < alwaysAll.length
  if (i >= 0) {
    // theirs stays exactly where and what it is (a copy would change what its relative paths mean, and later edits would stop
    // reaching Main); the deny goes in as --disallowedTools right before it, so the next word is an option and ends the list
    const w =
      guards !== null
        ? [`guards installed (${file}) but the launch args already include --settings: the guards are NOT active`]
        : []
    if (sandboxOn) w.push(`the launch args already include --settings: ${SANDBOX_NOT_ON}`)
    return {
      args: [...args.slice(0, i), ...allowFlags, ...DISALLOWED_TOOLS_ARGS, ...args.slice(i)],
      warnings: w,
      ...(sandboxOn
        ? {
            unlocked: true as const,
            once: [
              "The extra lock isn't applied to Main while its launch arguments include --settings; remove --settings from them, then restart Main.",
            ],
          }
        : {}),
      ...(unreadable ? { unreadable } : {}),
      ...(notRecorded ? { notRecorded: true as const } : {}),
    }
  }
  let pieces: OsSandboxPieces | undefined
  let lockDeny: string[] = []
  let mcp:
    | {
        flags: string[]
        args: string[]
        leftOut: string[]
        left: Array<{ name: string; why: string }>
        notes: string[]
        recheck: () => string | null
      }
    | undefined
  if (sandboxOn) {
    // the lock's own files (its MCP file, its launcher) are protected from Main's file tools by the guards' deny rules: with none, Main does not start
    if (guards === null)
      return {
        args,
        warnings: [],
        refusal: `the extra lock needs the guards installed (without them nothing keeps an agent from editing the lock's own files), so Main is not started; install the guards from Settings, then start again`,
      }
    // Claude Code's config folder is Main's own (its login environment), never this process's
    const userHome = io.userHome ?? homedir()
    const loginEnv = io.env ?? process.env
    const claudeDirOf = io.claudeDir ?? loginEnv.CLAUDE_CONFIG_DIR ?? join(userHome, '.claude')
    const r = prepareOsSandbox(
      {
        talosHome,
        userHome,
        folder: io.cwd ?? process.cwd(),
        launchArgs: args,
        ...(io.writableRoots ? { writableRoots: io.writableRoots } : {}),
        claudeDir: claudeDirOf,
      },
      { ...(io.ownerExcludes ? { ownerExcludes: io.ownerExcludes } : {}), write },
    )
    if ('refusal' in r) return { args, warnings: [], refusal: r.refusal }
    pieces = r.pieces
    // strict MCP: Claude Code reads only the file Talos writes (os-sandbox-mcp.ts), in a place a session can neither read nor write
    const folder = io.cwd ?? process.cwd()
    lockDeny = lockedMainDenyRules(
      userHome,
      claudeDirOf,
      claudeJsonHome(loginEnv as Record<string, string | undefined>, userHome, claudeDirOf),
      mcpConfigFiles(args, folder),
    )
    const fold = foldMcpFlags(
      args,
      folder,
      read,
      mcpWritableRoots({
        talosHome,
        userHome,
        folder,
        env: loginEnv,
        ...(io.writableRoots ? { writableRoots: io.writableRoots } : {}),
      }),
    )
    const planned = planSessionMcp({
      talosHome,
      userHome,
      folder,
      env: loginEnv,
      claudeDir: claudeDirOf,
      extra: fold.extra,
      ...(io.writableRoots ? { writableRoots: io.writableRoots } : {}),
    })
    if ('refusal' in planned)
      return {
        args,
        warnings: [],
        refusal: planned.refusal,
        // the refusal is the one reason the owner hears: the older note ("... so the extra lock stays on") is not also sent
        ...(unreadable ? { unreadable } : {}),
      }
    try {
      writeLockedFile(planned.plan.configPath, planned.plan.configJSON, talosHome)
    } catch (e) {
      return { args, warnings: [], refusal: (e as Error).message }
    }
    mcp = {
      flags: ['--strict-mcp-config', `--mcp-config=${planned.plan.configPath}`],
      args: fold.args,
      leftOut: planned.plan.leftOut.map((l) => l.name),
      left: planned.plan.leftOut,
      notes: fold.warnings,
      recheck: mcpRecheck(planned.plan.configPath, planned.plan.configJSON, mcpLauncherPath(talosHome)),
    }
  }
  const sandboxed = (s: Json): Json => (pieces ? withOsSandbox(s, pieces) : s)
  // with the lock off Main reads the owner's own MCP config; Nyx, for an approved Main, is one more file beside it (not strict, so it adds)
  const nyxFlags = pieces ? [] : nyxMainFlags(talosHome, write)
  const recheck = {
    ...(pieces
      ? {
          recheck: () => osSandboxRecheck(talosHome, io.cwd ?? process.cwd())() ?? mcp?.recheck() ?? null,
        }
      : {}),
    ...(mcp ? { mcp: { leftOut: mcp.leftOut, left: mcp.left, notes: mcp.notes } } : {}),
    ...(note ? { note } : {}),
    ...(pathRulesOff ? { once: [PATH_EDIT_OFF_LINE] } : {}),
    ...(unreadable ? { unreadable } : {}),
    ...(notRecorded ? { notRecorded: true as const } : {}),
  }
  if (guards === null)
    return {
      args: [
        '--settings',
        JSON.stringify(sandboxed(allowingStored(quietingNotices(denyingComputerUse({}, mcpOff), owned), always))),
        ...(mcp?.flags ?? []),
        ...nyxFlags,
        ...(mcp?.args ?? args),
      ],
      warnings: [],
      ...recheck,
    }
  const g = object(guards)
  if (!g) {
    const why = `the guards' file cannot be read: ${MAIN_LAUNCH_NOT_DENIED}`
    // with the switch on, a launch that cannot carry the sandbox does not start
    if (pieces) return { args, warnings: [], refusal: `${why}; and ${SANDBOX_NOT_ON}, so Main is not started` }
    return { args: [...allowFlags, '--settings', file, ...args], warnings: [why] }
  }
  // the installed rules, with any this version adds that they lack (guards installed by an older Talos)
  const perms = (typeof g.permissions === 'object' && g.permissions !== null ? g.permissions : {}) as Json
  const had = Array.isArray(perms.deny) ? (perms.deny as unknown[]) : []
  const nyxDeny = isApproved(talosHome, 'main') ? [] : [NYX_DENY]
  const added = isOwnCheck(g) ? [] : supervisorDenyRules(talosHome) // the smaller check names no bare file name (own-rules.ts)
  const deny = [...had, ...[...added, ...lockDeny, ...nyxDeny].filter((r) => !had.includes(r))]
  const current = { ...g, permissions: { ...perms, deny } }
  try {
    write(
      launch,
      JSON.stringify(
        sorted(sandboxed(allowingStored(quietingNotices(denyingComputerUse(current, mcpOff), owned), always))),
      ),
    )
  } catch (e) {
    const why = `${launch} could not be written (${(e as Error).message}): ${MAIN_LAUNCH_NOT_DENIED}`
    if (pieces) return { args, warnings: [], refusal: `${why}; and ${SANDBOX_NOT_ON}, so Main is not started` }
    return { args: [...allowFlags, '--settings', file, ...args], warnings: [why] }
  }
  return {
    args: ['--settings', launch, ...(mcp?.flags ?? []), ...nyxFlags, ...(mcp?.args ?? args)],
    warnings: [],
    ...recheck,
  }
}
