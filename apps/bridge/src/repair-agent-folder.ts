// `talos-app repair-agent-folder <dir> [--json] [--yes] [--no-layout]`: one idempotent action that makes an agent folder from an
// OLDER Talos (an old Agent Kit, an old clone) work with THIS install. Run by the Talos app and by install.sh, never by a session
// (it refuses under CLAUDECODE or a worker nonce, and talos.ts / the guards list it as app-only). It changes only what is Talos's own:
//   1. the talos-app server in <dir>/.mcp.json (command and cli path now run this clone; the owner's other servers stay);
//   2. the launch script start-talos.sh, when this installer wrote it and its "# talos-clone:" line names another clone: only that
//      clone's path is replaced, in the clone line and the exec line; the owner's other edits stay;
//   3. bridge.pid / bot.pid files whose process is not running (runtime state, never the owner's notes);
//   4. the kit's hook registrations in .claude/settings.json (settings-merge.py, which only ever adds; only hooks whose script is in
//      the folder's hooks/) and, when the guards are installed, `guards refresh` (re-pins them to this bun and this clone);
//   5. an old plain layout (hooks/ and scripts/ as real folders) moves onto the plugin layout with the kit's own migration
//      (talos-migrate.py, the move `talos update` runs), when a release is installed and the folder is stamped (--no-layout: not).
// Then it CHECKS that the talos-app entry really launches: the command exists, is a new enough bun and starts, and every path in it
// exists; the entry's own bun runs this clone's cli.ts.
// Without --yes nothing is written: it says what it would change and exits 10. Exit codes: 0 done and verified (or nothing to do),
// 1 refused or not verified, 10 needs your yes. With --json the one line printed is
//   { ok, verified, changed: [plain sentences], would_change: [...], needs_consent, why, notes: [...] }.
// CLAUDE.md, memory/, wiki/, .learnings/ and .env are never written. A launch script it rewrites is kept as .bak-<time>-<pid> beside it.
import { spawnSync } from 'node:child_process'
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { homeAsAgentDir } from './apps/cli.ts'
import { BUN_FLOOR, bunAtLeast } from './bun-floor.ts'
import { claudeConfigDir } from './claude-dir.ts'
import type { CliIO } from './cli-main.ts'
import type { BridgeEnv } from './config.ts'
import { CHECKOUT, currentBun, guardsSettings, runInstallGuards } from './guards/install.ts'
import { runGuardsRefresh } from './guards/refresh.ts'
import {
  bridgeServer,
  bunPath,
  installMcp,
  isBunExecutable,
  mcpEntry,
  mcpEntryState,
  mcpProtectedRoots,
  readMcpEntry,
} from './mcp-config.ts'
import {
  backupChecked,
  backupFileChecked,
  closeChecked,
  isProblem,
  openChecked,
  writeThrough,
} from './safe-settings.ts'
import { guardHookInfo, redactCommand, removeStaleHooks, type StaleHook, staleHooks } from './stale-hooks.ts'
import { talosPython } from './talos-python.ts'

const BRIDGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO = resolve(BRIDGE_DIR, '..', '..')
const KIT = join(REPO, 'kit')
const LAUNCH_MARK = 'Written by the Talos install.sh.'
const HOOK_SCRIPT = /hooks\/([A-Za-z0-9_.-]+\.(?:py|sh))/

export type RepairResult = {
  ok: boolean
  verified: boolean
  changed: string[]
  would_change: string[]
  needs_consent: boolean
  why: string
  notes: string[]
  /** Hooks in .claude/settings.json or settings.local.json that cannot run. Those Talos wrote (`removable: true`) are removed with --yes; the others are listed with a note and left alone. */
  stale_hooks: StaleHook[]
  /** The talos-app server used its own Talos home; it will use this app's home, so that home's phone pairing is not used any more. */
  drops_pairing: boolean
  pairing_note: string
}

/** Test seams: where pid files live besides the agent folder and the Talos home, whether a pid is alive, the kit folder. */
export type RepairDeps = {
  userHome?: string
  telegramStateDir?: string
  extraPidDirs?: string[]
  alive?: (pid: number) => boolean
  kitHome?: string
  noLayout?: boolean
  /** The guards re-pin (a test stands in for it to see a refusal). */
  guardsRefresh?: typeof runGuardsRefresh
  /** The guards install (a test stands in for it). */
  installGuards?: typeof runInstallGuards
  claudeConfigDir?: string
}

const real = (p: string): string => {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}
const defaultAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** A pid file whose process is not running. Its text is kept to check, just before it is removed, that nothing has rewritten it. */
export type StalePid = { path: string; text: string }

/** Pid files that name a process that is not alive. A live process under the number is never judged (a recycled pid stays). */
export function stalePidFiles(dirs: string[], alive: (pid: number) => boolean = defaultAlive): StalePid[] {
  const out: StalePid[] = []
  for (const d of new Set(dirs)) {
    for (const name of ['bridge.pid', 'bot.pid']) {
      const path = join(d, name)
      let text: string
      try {
        if (!lstatSync(path).isFile()) continue
        text = readFileSync(path, 'utf8')
      } catch {
        continue
      }
      let j: unknown
      try {
        j = JSON.parse(text)
      } catch {
        j = undefined
      }
      const n = j && typeof j === 'object' ? (j as { pid?: unknown }).pid : Number(text.trim())
      // a file that does not say a pid in a form this reads ({"pid":"123"}, text, an empty file) is somebody's, and is never deleted
      if (typeof n !== 'number' || !Number.isInteger(n) || n <= 1) continue
      if (!alive(n)) out.push({ path, text })
    }
  }
  return out
}

/** Removes the pid files, each only if it still holds what was read (a program that started meanwhile has rewritten it). */
export function clearPidFiles(stale: StalePid[]): void {
  for (const s of stale) {
    try {
      if (readFileSync(s.path, 'utf8') === s.text) rmSync(s.path, { force: true })
    } catch {
      // gone already
    }
  }
}

/** The quoting `printf %q` gives the paths install.sh writes into start-talos.sh: plain characters bare, the rest backslashed. */
export const bashQuote = (p: string): string => p.replace(/[^A-Za-z0-9_@%+=:,./-]/g, (c) => `\\${c}`)
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The talos-app server in <dir>/.mcp.json runs with its own Talos home (a TALOS_APP_HOME that is not this app's): that home holds the
 * phone pairing. Pointing the entry at this app's home drops it. The plain sentence, or undefined.
 */
export function pairingDrop(dir: string, appHome: string): string | undefined {
  const entry = readMcpEntry(dir) as { env?: Record<string, unknown> } | undefined
  const given =
    entry && typeof entry === 'object' && entry.env && typeof entry.env === 'object'
      ? entry.env.TALOS_APP_HOME
      : undefined
  if (typeof given !== 'string' || !given || real(given) === real(appHome)) return undefined
  return `The talos-app server in .mcp.json used its own Talos home (${given}), which holds a phone pairing. It will use this app's home (${appHome}) instead, so that pairing is not used any more: pair the phone again from the app.`
}

/**
 * The launch script this installer wrote, when its clone line names another clone: that clone's path is replaced by this one's in the
 * clone line and the exec line (whole paths, quoted as install.sh quotes them). Every other line and word, the owner's own edits
 * included, stays as it was. (`talos-app start` itself refuses while the Talos app runs the folder; nothing is added to the script.)
 */
function launchRewrite(dir: string): { path: string; text: string } | undefined {
  const path = join(dir, 'start-talos.sh')
  let text: string
  try {
    if (!lstatSync(path).isFile()) return undefined
    text = readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
  if (!text.includes(LAUNCH_MARK)) return undefined
  const lines = text.split('\n')
  let changed = false
  const at = lines.findIndex((l) => l.startsWith('# talos-clone: '))
  const old = at < 0 ? '' : (lines[at] as string).slice('# talos-clone: '.length)
  if (old && real(old) !== real(REPO)) {
    // The clone's own two files, whole paths only (the cli and the mod), in ONE pass over each exec line: this clone may sit inside the old
    // one, and the agent folder may too, so the bare old path is never replaced (a second pass or a bare prefix would damage them).
    const oldPath = new RegExp(
      `(?<=^|[\\s="'])(?:${escapeRe(bashQuote(old))}|${escapeRe(old)})(/apps/bridge/src/cli\\.ts|/plugins/talos-app-mod)(?=[\\s"']|$)`,
      'g',
    )
    lines[at] = `# talos-clone: ${REPO}`
    for (let i = 0; i < lines.length; i++) {
      if (!(lines[i] as string).startsWith('exec ')) continue
      lines[i] = (lines[i] as string).replace(oldPath, (_m, tail: string) => bashQuote(`${REPO}${tail}`))
    }
    changed = true
  }
  return changed ? { path, text: lines.join('\n') } : undefined
}

/** Writes the new launch script beside the old one, then renames it over (never a half-written script), keeping the old copy. */
function writeLaunch(l: { path: string; text: string }): void {
  backupFileChecked(l.path, [])
  const mode = statSync(l.path).mode & 0o777
  const tmp = `${l.path}.tmp-${process.pid}`
  writeFileSync(tmp, l.text, { mode })
  renameSync(tmp, l.path)
}

/** The bun to write into the entry: the one on the PATH when it is the bun running this repair, else the running bun itself. */
function pinnedBun(): string {
  const onPath = bunPath()
  if (isAbsolute(onPath)) {
    const r = spawnSync(onPath, ['--version'], { encoding: 'utf8', timeout: 5000 })
    if (r.status === 0 && r.stdout.trim() === Bun.version) return onPath
  }
  return isBunExecutable(process.execPath) ? currentBun() : onPath
}

/** The PATH Claude Code starts an MCP server with when the entry sets none: the folders a Mac login shell puts bun and claude in. */
const claudePath = (userHome: string) =>
  [join(userHome, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':')

const firstLine = (s: string) => s.trim().split('\n')[0] ?? ''

/**
 * Does the talos-app entry in <dir>/.mcp.json really launch? undefined = yes, else the plain reason it does not. It checks the
 * files, then RUNS the entry's own bun twice: `--version` (a new enough bun for this machine) and this clone's cli.ts with `help`
 * (the bun, its architecture and the clone's node_modules all work). A bare command is looked up on the PATH the entry sets, else
 * on the PATH Claude Code would use, never on this process's.
 */
export function entryProblem(dir: string, userHome: string = homedir()): string | undefined {
  const entry = readMcpEntry(dir) as { command?: unknown; args?: unknown; env?: unknown } | undefined
  if (!entry || typeof entry !== 'object') return `${join(dir, '.mcp.json')} has no talos-app server`
  if (typeof entry.command !== 'string' || !entry.command) return 'the talos-app server in .mcp.json has no command'
  const cmd = entry.command
  const eenv: Record<string, string> = {}
  if (entry.env && typeof entry.env === 'object')
    for (const [k, v] of Object.entries(entry.env)) if (typeof v === 'string') eenv[k] = v
  const path = eenv.PATH ?? claudePath(userHome)
  const found = isAbsolute(cmd) ? (existsSync(cmd) ? cmd : null) : Bun.which(cmd, { PATH: path })
  if (!found) return `the talos-app server runs ${cmd}, and that program is not there`
  try {
    accessSync(found, constants.X_OK)
    if (!statSync(found).isFile()) return `${found} is not a program`
  } catch {
    return `the talos-app server runs ${found}, and it cannot be run`
  }
  const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === 'string') : []
  for (const a of args) {
    const p = a.startsWith('--config=') ? a.slice('--config='.length) : a
    if (isAbsolute(p) && !existsSync(p)) return `the talos-app server needs ${p}, and it is not there`
  }
  if (mcpEntryState(entry, BRIDGE_DIR) !== 'current')
    return 'the talos-app server in .mcp.json runs another copy of Talos, not this one'
  const env = { ...process.env, PATH: path, ...eenv }
  const v = spawnSync(found, ['--version'], { encoding: 'utf8', timeout: 5000, env })
  if (v.error || v.status !== 0) return `the bun the talos-app server runs (${found}) does not start`
  if (!bunAtLeast(v.stdout.trim(), BUN_FLOOR))
    return `the bun the talos-app server runs (${found}) is version ${v.stdout.trim()}, older than ${BUN_FLOOR}, the oldest Talos supports`
  const smoke = args.map((a) => (a === bridgeServer(BRIDGE_DIR) ? join(BRIDGE_DIR, 'src', 'cli.ts') : a))
  const r = spawnSync(found, [...smoke, 'help'], { encoding: 'utf8', timeout: 20_000, env })
  if (r.error || r.status !== 0)
    return `the talos-app server does not start (${r.error ? 'it took too long' : firstLine(r.stderr || r.stdout) || `exit ${r.status}`})`
  return undefined
}

/** Why the talos-app entry that is in <dir>/.mcp.json is stale (its program is gone, or it is the older form), or undefined. No process is run. */
export function entryStale(dir: string, userHome: string = homedir()): string | undefined {
  const entry = readMcpEntry(dir) as { command?: unknown; args?: unknown; env?: unknown } | undefined
  if (!entry || typeof entry !== 'object') return undefined
  const cmd = typeof entry.command === 'string' ? entry.command : ''
  const penv = entry.env && typeof entry.env === 'object' ? (entry.env as Record<string, unknown>).PATH : undefined
  const path = typeof penv === 'string' ? penv : claudePath(userHome)
  const found = !cmd ? null : isAbsolute(cmd) ? (existsSync(cmd) ? cmd : null) : Bun.which(cmd, { PATH: path })
  if (!found) return `it runs ${cmd || 'nothing'}, and that program is not there`
  const state = mcpEntryState(entry, BRIDGE_DIR)
  if (state === 'old') return 'it is the older form'
  return undefined
}

/** The kit's hook template with every hook whose script is not in this folder's hooks/ taken out (a registered missing script blocks every job). */
function templateFor(dir: string): string {
  const template = JSON.parse(readFileSync(join(KIT, 'templates', 'dot-claude', 'settings.json'), 'utf8')) as {
    hooks?: Record<string, { hooks?: { command?: string }[] }[]>
  }
  for (const [ev, groups] of Object.entries(template.hooks ?? {})) {
    for (const g of groups) {
      g.hooks = (g.hooks ?? []).filter((h) => {
        const m = HOOK_SCRIPT.exec(h.command ?? '')
        return !m || existsSync(join(dir, 'hooks', m[1] as string))
      })
    }
    ;(template.hooks as Record<string, unknown>)[ev] = groups.filter((g) => (g.hooks ?? []).length > 0)
  }
  return JSON.stringify(template)
}

/**
 * The kit's hook merge for .claude/settings.json. python never touches the live path: the file is resolved once, checked and opened
 * (safe-settings.ts), its content goes to a scratch copy of the folder (the real hooks/ linked in), settings-merge.py runs there, and the
 * result is written back through the descriptor that was checked, after a copy of the old content is kept beside the file.
 */
function mergeHooks(dir: string, apply: boolean, talosHome?: string): { needed: boolean; error?: string } {
  const settings = join(dir, '.claude', 'settings.json')
  const script = join(KIT, 'scripts', 'settings-merge.py')
  if (!existsSync(settings) || !existsSync(join(dir, 'hooks')) || !existsSync(script)) return { needed: false }
  const c = openChecked(settings, mcpProtectedRoots(talosHome), apply)
  if (!c) return { needed: false }
  if (isProblem(c))
    return {
      needed: false,
      error: c.problem.replace(/; nothing was changed\.$/, '. The kit hooks were not checked there'),
    }
  let scratch = ''
  try {
    let input: string
    try {
      input = templateFor(dir)
    } catch (e) {
      return {
        needed: false,
        error: `the kit's hook template could not be read (${(e as Error).message}), so its hooks were not checked`,
      }
    }
    scratch = mkdtempSync(join(tmpdir(), 'talos-repair-merge-'))
    mkdirSync(join(scratch, '.claude'))
    writeFileSync(join(scratch, '.claude', 'settings.json'), c.text)
    symlinkSync(realpathSync(join(dir, 'hooks')), join(scratch, 'hooks'))
    const args = [script, '--agent-dir', scratch, '--template', '/dev/stdin', ...(apply ? ['--apply'] : [])]
    const py = talosPython()
    if (!py)
      return {
        needed: false,
        error:
          'python3 could not be started (there is none; the Talos app supplies one), so the kit hooks in .claude/settings.json were not checked',
      }
    const r = spawnSync(py, args, {
      encoding: 'utf8',
      input,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    })
    if (r.error)
      return {
        needed: false,
        error: 'python3 could not be started, so the kit hooks in .claude/settings.json were not checked',
      }
    if (r.status !== 0)
      return {
        needed: false,
        error: `the kit's hook merge stopped: ${(r.stdout + r.stderr).replaceAll(scratch, dir).trim().split('\n').pop()}`,
      }
    const needed = /\b(would add|adding|would update|updating) /.test(r.stdout)
    if (apply && needed) {
      backupChecked(settings, c)
      writeThrough(c, readFileSync(join(scratch, '.claude', 'settings.json'), 'utf8'))
    }
    return { needed }
  } finally {
    closeChecked(c)
    if (scratch) rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * What the guards in the Talos home are: `none`, `this` (pinned to this clone), `other-live` (another clone's, whose files are all there: it
 * still works), `stale` (a clone or bun of the hook is gone: it stops every command) or `unknown` (not a guard hook this reads).
 */
function inspectGuards(home: string): {
  state: 'none' | 'this' | 'other-live' | 'stale' | 'unknown'
  checkout?: string
} {
  const file = guardsSettings(home)
  if (!existsSync(file)) return { state: 'none' }
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as {
      hooks?: Record<string, { hooks?: { command?: unknown }[] }[]>
    }
    for (const g of j.hooks?.PreToolUse ?? [])
      for (const h of g.hooks ?? []) {
        const info = typeof h.command === 'string' ? guardHookInfo(h.command) : undefined
        if (!info) continue
        if (info.files.some((f) => !existsSync(f))) return { state: 'stale', checkout: info.checkout }
        return { state: real(info.checkout) === real(REPO) ? 'this' : 'other-live', checkout: info.checkout }
      }
  } catch {
    // unreadable: the refresh below decides
  }
  return { state: 'unknown' }
}

function layoutMove(dir: string, kitHome: string, apply: boolean): { needed: boolean; note?: string; error?: string } {
  const plain = ['hooks', 'scripts'].some((n) => {
    try {
      const st = lstatSync(join(dir, n))
      return st.isDirectory() && !st.isSymbolicLink()
    } catch {
      return false
    }
  })
  if (!plain) return { needed: false }
  const release = join(kitHome, 'current', 'talos-kit')
  if (!existsSync(join(dir, '.talos-version')))
    return { needed: false, note: 'Your agent folder has no .talos-version yet, so its file layout was left as it is.' }
  if (!existsSync(join(release, 'hooks')))
    return {
      needed: false,
      note: 'Your agent folder still has the old file layout. The kit updater moves it (talos update), once a kit release is installed.',
    }
  if (!apply) return { needed: true }
  const py = talosPython()
  if (!py) return { needed: true, error: 'no python3 to move the file layout (the Talos app supplies one)' }
  const r = spawnSync(
    py,
    [
      join(release, 'scripts', 'talos-migrate.py'),
      'up',
      '--agent',
      dir,
      '--release',
      release,
      '--kit-home',
      kitHome,
      '--live',
    ],
    { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
  )
  if (r.status === 0) return { needed: true }
  const lines = (r.stdout + r.stderr).trim().split('\n')
  // the move's own reason, which names the hook; the last line only says to read the lines above
  const why = lines.find((l) => l.startsWith('plugin-move: stopped')) ?? lines.at(-1)
  return { needed: true, error: `moving the file layout stopped: ${why}` }
}

export function repairAgentFolder(
  env: BridgeEnv,
  dir: string,
  apply: boolean,
  deps: RepairDeps = {},
): { result: RepairResult; code: number } {
  const res: RepairResult = {
    ok: true,
    verified: false,
    changed: [],
    would_change: [],
    needs_consent: false,
    why: '',
    notes: [],
    stale_hooks: [],
    drops_pairing: false,
    pairing_note: '',
  }
  const refuse = (why: string) => {
    res.ok = false
    res.why = `${why} Nothing was changed.`
    return { result: res, code: 1 }
  }
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return refuse(`${dir} is not a folder.`)
  if (homeAsAgentDir(env, dir)) return refuse('That is your home folder, not an agent folder.')
  const userHome = deps.userHome ?? homedir()
  const todo: { say: string; run: () => string | undefined; moved?: () => boolean }[] = []
  let stopped: string | undefined
  const entry = mcpEntry(BRIDGE_DIR, env.home, dir, pinnedBun())
  let plan: ReturnType<typeof installMcp>
  try {
    plan = installMcp(dir, entry, true, mcpProtectedRoots(env.home))
  } catch (e) {
    return refuse((e as Error).message)
  }
  if (plan.changed)
    todo.push({
      say: 'the talos-app server in .mcp.json now runs this Talos (your other servers are kept)',
      run: () => {
        backupFileChecked(plan.path, mcpProtectedRoots(env.home))
        installMcp(dir, entry, false, mcpProtectedRoots(env.home))
        return undefined
      },
    })
  const launch = launchRewrite(dir)
  if (launch)
    todo.push({
      say: 'start-talos.sh now names this Talos (the old copy is kept as start-talos.sh.bak-<time>)',
      run: () => {
        writeLaunch(launch)
        return undefined
      },
    })
  const hooks = mergeHooks(dir, false, env.home)
  const staleH = staleHooks(dir, env.home)
  res.stale_hooks = staleH.map((h) => ({ ...h, command: redactCommand(h.command) }))
  const removable = staleH.filter((h) => h.removable)
  if (removable.length)
    todo.push({
      say: `removed ${removable.length === 1 ? 'a hook' : `${removable.length} hooks`} Talos wrote from .claude/settings.json or settings.local.json that cannot run (a bun, script or clone that is gone; a copy of each file is kept as .bak-<time>)`,
      run: () => {
        removeStaleHooks(dir, staleH, env.home)
        // a kit hook the removal took out (its registration was stale) is registered again, when its script is there
        return hooks.needed ? undefined : mergeHooks(dir, true, env.home).error
      },
    })
  const pairing = pairingDrop(dir, env.home)
  if (pairing) {
    res.drops_pairing = true
    res.pairing_note = pairing
    res.notes.push(pairing)
  }
  const pidDirs = [
    env.home,
    dir,
    deps.telegramStateDir || join(userHome, '.claude', 'channels', 'telegram'),
    ...(deps.extraPidDirs ?? []),
  ]
  const stale = stalePidFiles(pidDirs, deps.alive)
  if (stale.length)
    todo.push({
      say: `cleared ${stale.length === 1 ? 'a leftover process file' : `${stale.length} leftover process files`} (${stale.map((p) => p.path.split('/').pop()).join(', ')}) from a program that is no longer running`,
      run: () => {
        clearPidFiles(stale)
        return undefined
      },
    })
  if (hooks.error) res.notes.push(hooks.error)
  if (hooks.needed)
    todo.push({
      say: "added the kit's hooks that .claude/settings.json was missing",
      run: () => mergeHooks(dir, true, env.home).error,
    })
  // the guards in the Talos home were installed from a clone (or a bun) that is gone: they stop every command, and no refresh can move them
  // (it never pins another clone). With the owner's yes, install-guards runs from THIS clone, as the owner would run it.
  const guards = inspectGuards(env.home)
  if (guards.state === 'stale')
    todo.push({
      say: `re-installed the guard hook from this Talos (the one in the Talos home was installed from ${guards.checkout}, which is gone)`,
      run: () => {
        const lines: string[] = []
        let claudeHome: string
        try {
          claudeHome = claudeConfigDir(userHome, deps.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR)
        } catch (e) {
          return `the guard hook could not be re-installed: ${(e as Error).message}`
        }
        const rc = (deps.installGuards ?? runInstallGuards)(
          { home: env.home, checkout: CHECKOUT, claudeHome, userHome },
          [],
          { out: () => {}, err: (l) => lines.push(l) },
        )
        return rc === 0 ? undefined : `the guard hook could not be re-installed (${lines.at(-1) ?? 'no reason given'})`
      },
    })
  const kitHome =
    deps.kitHome ??
    process.env.TALOS_KIT_HOME ??
    join(process.env.XDG_DATA_HOME || join(userHome, '.local', 'share'), 'talos', 'kit')
  const layout = deps.noLayout ? { needed: false } : layoutMove(dir, kitHome, false)
  if ('note' in layout && layout.note) res.notes.push(layout.note)
  // last: a stop here must not keep a stale guard hook from being re-installed or re-pinned
  if (layout.needed)
    todo.push({
      say: 'moved the old file layout onto the plugin layout',
      run: () => {
        stopped = layoutMove(dir, kitHome, true).error
        return undefined
      },
      moved: () => !stopped,
    })
  res.would_change = todo.map((t) => t.say)
  if (!apply) {
    const bad = entryProblem(dir, userHome)
    res.verified = bad === undefined
    res.needs_consent = todo.length > 0
    if (todo.length) {
      res.why = `To fix your agent folder, Talos would: ${res.would_change.join('; ')}. Run again with --yes to do it. Nothing was changed.`
      return { result: res, code: 10 }
    }
    res.why = bad
      ? `${bad}. Nothing in this folder needs changing that Talos can fix.`
      : 'Your agent folder already works with this Talos. Nothing was changed.'
    return { result: res, code: bad ? 1 : 0 }
  }
  for (const t of todo) {
    try {
      const err = t.run()
      if (err) {
        res.ok = false
        res.why = `${err}. Run it again after fixing that.`
        return { result: res, code: 1 }
      }
      if (t.moved?.() ?? true) res.changed.push(t.say)
    } catch (e) {
      res.ok = false
      res.why = `${(e as Error).message}. Run it again after fixing that.`
      return { result: res, code: 1 }
    }
  }
  // the guards in the Talos home (when installed) are re-pinned to this bun and this clone. A refusal is never swallowed: the old guard hook may
  // still deny every command, so the repair is not ok. "Not installed" is fine (there is no guard hook to be stale).
  const lines: string[] = []
  const rc = (deps.guardsRefresh ?? runGuardsRefresh)({ home: env.home, checkout: CHECKOUT, bun: currentBun() }, [], {
    out: (l) => lines.push(l),
    err: () => {},
  })
  if (rc === 0 && lines.some((l) => /changed \S/.test(l))) res.changed.push('re-pinned the guard hook to this Talos')
  const refused = rc === 0 ? undefined : /refused ([a-z-]+)/.exec(lines.join('\n'))?.[1]
  if (refused === 'checkout-moved' && guards.state === 'other-live') {
    // another clone's guard hook that still works: not this repair's to move
    res.notes.push(
      `The guard hook in the Talos home belongs to another clone of Talos (${guards.checkout}) that still works; it was left as it is.`,
    )
  } else if (refused && refused !== 'not-installed') {
    res.ok = false
    res.verified = false
    res.why =
      refused === 'checkout-moved'
        ? 'The guard hook in the Talos home was installed from another clone of Talos, so it was not re-pinned and may still stop every command from this agent. Run talos-app install-guards from this clone, then check again.'
        : `The guard hook in the Talos home was not re-pinned (${refused}), so it may still stop every command from this agent. Run talos-app install-guards from this clone, then check again.`
    return { result: res, code: 1 }
  }
  if (stopped) {
    res.ok = false
    // the move says "nothing was changed" of itself; after an earlier step of this repair only "nothing was moved" is true
    const why = res.changed.length
      ? `${stopped.replace('nothing was changed', 'nothing was moved')} Already done before that: ${res.changed.join('; ')}`
      : stopped
    res.why = `${why}. Run it again after fixing that.`
    return { result: res, code: 1 }
  }
  const bad = entryProblem(dir, userHome)
  res.verified = bad === undefined
  if (bad) {
    res.ok = false
    res.why = `${bad}.`
    return { result: res, code: 1 }
  }
  res.why = res.changed.length
    ? `Fixed your agent folder: ${res.changed.join('; ')}.`
    : 'Your agent folder already works with this Talos. Nothing was changed.'
  return { result: res, code: 0 }
}

const USAGE = 'usage: talos-app repair-agent-folder <dir> [--json] [--yes] [--no-layout]'

export async function cmdRepairAgentFolder(
  env: BridgeEnv,
  argv: string[],
  io: CliIO,
  raw: Record<string, string | undefined> = process.env,
): Promise<number> {
  // the Talos app and install.sh run this; an agent session never does (it can re-pin the guards)
  if (raw.CLAUDECODE || raw.TALOS_APP_WORKER_NONCE) {
    io.err('talos-app: repair-agent-folder is run by the Talos app and the installer, never from an agent session.')
    return 1
  }
  let parsed: ReturnType<
    typeof parseArgs<{
      options: { json: { type: 'boolean' }; yes: { type: 'boolean' }; 'no-layout': { type: 'boolean' } }
      allowPositionals: true
    }>
  >
  try {
    parsed = parseArgs({
      args: argv,
      options: { json: { type: 'boolean' }, yes: { type: 'boolean' }, 'no-layout': { type: 'boolean' } },
      allowPositionals: true,
      strict: true,
    })
  } catch (e) {
    io.err(`talos-app: ${(e as Error).message}. ${USAGE}`)
    return 1
  }
  const [folder] = parsed.positionals
  if (!folder || parsed.positionals.length > 1) {
    io.err(`talos-app: ${USAGE}`)
    return 1
  }
  const { result, code } = repairAgentFolder(env, resolve(folder), Boolean(parsed.values.yes), {
    noLayout: Boolean(parsed.values['no-layout']),
    ...(raw.TELEGRAM_STATE_DIR ? { telegramStateDir: raw.TELEGRAM_STATE_DIR } : {}),
    ...(raw.HOME ? { userHome: raw.HOME } : {}),
  })
  if (parsed.values.json) io.out(JSON.stringify(result))
  else {
    io.out(result.why)
    for (const n of result.notes) io.out(n)
    for (const h of result.stale_hooks)
      io.out(
        `${h.removable ? 'stale hook' : 'hook that cannot run, left as it is'} in ${h.file} (${h.event}): ${h.command}`,
      )
  }
  return code
}
