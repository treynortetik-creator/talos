// What the guard hook and the permission deny rules protect, and the one function that decides a tool call. Both outputs
// of `talos-app install-guards` come from the same `GuardConfig`, so the hook and the rules never disagree.

import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import {
  MAIN_DIALOG_CARD_FILE,
  MAIN_DIALOG_RESULT_FILE,
  SIGNIN_FILES,
  WORKER_FILES,
} from '@talos-app/protocol/guard-files'
import { MAIN_APP_SIGNAL_FILES, MAIN_WAKE_FILE } from '../main-wake-files.ts'
import { MCP_SIGNIN_NEVER, MCP_SIGNIN_READ_DENIED } from '../mcp-signin-files.ts'
import { realFileSync, walkLinks } from '../real-file.ts'
import { appOnly, kitVendorDir, terminalOnly, terminalOnlyNames } from '../talos.ts'
import { installerRefused } from './installer-words.ts'
import {
  FOLDER_DROP_PASS,
  KEY_DIRS,
  KEY_FILES,
  MCP_ADDED_FILE,
  OLD_FOLDER,
  oldFolders,
  PRIVATE_NAMES,
} from './key-files.ts'
import { keysReadDecision } from './keys-guard.ts'
import { spellings } from './path-spellings.ts'
import { appHomeDirs, pipIntoApp } from './pip-guard.ts'
import { hasAbsoluteSearchFiles, isSearchCommand, refusedSearchOption, searchPathWords } from './search-words.ts'
import { SECRET_STORE_DENY, secretStoreRefusal } from './secret-store.ts'
import {
  commandSelectsChild,
  copySpec,
  globMatch,
  globStem,
  headOf,
  type Parsed,
  parseCommands,
  simpleCommands,
  TARGET_LAST,
  targetsOf,
  WRAPPERS,
} from './shell-words.ts'
import { disguisesSupervisorStart, FAKE_TTY, LOOSE_GATED, ownWindowRefusal, plainText } from './terminal-words.ts'

export { KEY_DIRS, KEY_FILES } from './key-files.ts'

export type GuardConfig = {
  home: string
  checkout: string
  claudeHome: string
  /** The user's own home folder, as `~`, `$HOME` and `${HOME}` in a command mean it. Fixed at install, not read from the environment. */
  userHome: string
  /** Absolute paths from docs/protected-paths.txt in the running checkout. */
  protectedPaths: string[]
  /** Files and folders no tool call may write. */
  writeDenied: string[]
  /** `own`: the smaller check every new Mac starts with (own-rules.ts). Absent: the full guards of `talos-app install-guards`. */
  scope?: 'own'
}

/** `cwd` is the hook input's working folder (Claude Code sends it to every hook); absent, relative names are not taken as the home's. */
export type GuardCall = { tool_name: string; tool_input?: unknown; cwd?: string }
export type GuardDeny = { deny: string }

/** The tools that write a file. */
export const WRITE_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'] as const

export function buildGuardConfig(a: {
  home: string
  checkout: string
  claudeHome: string
  userHome?: string
  /** The kit's vendor folder. Absent: from the environment, as at install. The refresh passes the installed one: it reads no environment. */
  kitDir?: string
}): GuardConfig {
  const checkout = real(a.checkout)
  const listed = existsSync(join(checkout, 'docs', 'protected-paths.txt'))
    ? readFileSync(join(checkout, 'docs', 'protected-paths.txt'), 'utf8')
    : ''
  const protectedPaths = listed
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => join(checkout, l))
  // The kit's releases and `current`: a release the agent could write is a release that would run as the agent's own guards.
  // `talos update` is the only way in, and it checks a signature first.
  protectedPaths.push(real(a.kitDir ?? kitVendorDir(process.env, a.userHome ?? homedir())))
  return {
    home: real(a.home),
    checkout,
    claudeHome: real(a.claudeHome),
    userHome: real(a.userHome ?? homedir()),
    protectedPaths,
    writeDenied: [
      ...protectedPaths,
      checkout,
      // The Mac app's own folder (its git checkout): the updater runs git there and
      // runs the checkout's install.sh, so a session that could write its .git/config, a hook or a ref would get its code run by the
      // updater. Read freely, never written: the file tools (guardDecision), a shell (bashDecision) and the one Edit( ) rule (denyRules).
      real(appSupportDir(a.userHome ?? homedir())),
      // the Talos home's own files and folders no tool call may write (HOME_WRITE_DENIED, below: one list for these rules and the OS sandbox)
      ...HOME_WRITE_DENIED.map((f) => join(real(a.home), f)),
      join(real(a.claudeHome), 'plugins'),
      join(real(a.claudeHome), 'dev-mods'),
    ],
  }
}

/** The Mac app's own folder under the owner's home (`app.talos.desktop` is the app's bundle id). Compared without case, as macOS disks are. */
export const appSupportDir = (userHome: string): string =>
  join(userHome, 'Library', 'Application Support', 'app.talos.desktop')

/** Verbs of git that change a repository (its config, hooks, refs, index or files); reading ones (log, status, diff, show, rev-parse) are not here. */
export const GIT_MUTATES =
  /\bgit\b[^;&|\n]*?\s(?:checkout|switch|reset|clean|commit|add|rm|mv|config|pull|fetch|merge|rebase|restore|stash|apply|am|cherry-pick|revert|update-ref|symbolic-ref|worktree|gc|prune|init|clone|push|submodule|(?:branch|tag)\s+(?:-[dDmMfcC]\b|--(?:delete|force|move|copy|set-upstream-to|unset-upstream)\b|[^-\s])|remote\s+(?:add|remove|rm|rename|set-url|set-head|prune|update))\b/

/** realpath of the deepest part that exists, so a symlink or `..` cannot step round a rule. */
export function real(p: string): string {
  let cur = resolve(p)
  const tail: string[] = []
  while (!existsSync(cur) && dirname(cur) !== cur) {
    // basename, not a slice past dirname: under `/` that slice ate the name's first letter (`/srv-x` became `/rv-x`)
    tail.unshift(basename(cur))
    cur = dirname(cur)
  }
  // the deepest part that exists may be a file (an Edit's file_path): walked, never named by another hard link (real-file.ts).
  // Where its spelling cannot be read (a folder on the way with no read bit), still where its links lead: never the link's text.
  try {
    cur = realFileSync(cur)
  } catch {
    try {
      cur = walkLinks(cur)
    } catch {}
  }
  return join(cur, ...tail)
}

const under = (p: string, target: string) => p === target || p.startsWith(target + sep)

/** `Edit(//abs/path)` is Claude Code's spelling of an absolute path in a permission rule. */
export function denyRules(cfg: GuardConfig): string[] {
  const edit = cfg.writeDenied.flatMap((p) => [`Edit(/${p})`, `Edit(/${p}/**)`])
  const keys = [
    ...sdkPrivateReadRules(cfg.home),
    ...KEY_FILES.map((f) => `Read(/${join(cfg.home, f)})`),
    ...KEY_DIRS.flatMap((d) => [`Read(/${join(cfg.home, d)})`, `Read(/${join(cfg.home, d)}/**)`]),
    // the secret store's folder (a keyring-less computer's file_0600 backend): no read through the tools either
    ...['', '/**'].map((tail) => `Read(/${join(cfg.home, 'secrets')}${tail})`),
    ...[...SIGNIN_NEVER, ...MCP_SIGNIN_READ_DENIED, MCP_ADDED_FILE].map((f) => `Read(/${join(cfg.home, f)})`),
  ]
  const gated = [
    ...terminalOnlyNames('talos-app').map((n) => `Bash(talos-app ${n}:*)`),
    ...terminalOnlyNames('talos').map((n) => `Bash(talos ${n}:*)`),
    // app-only (talos.ts appOnly): the Mac app runs it, never a session
    'Bash(talos-app enroll-own-window:*)',
    ...['guards', 'join', 'folder-drop', 'repair-agent-folder', 'own-server'].map((n) => `Bash(talos-app ${n}:*)`),
    ...SECRET_STORE_DENY,
  ]
  // needs-you prompts: the files the Mac and the bridge pass an answer through, in every thread's folder
  const dialog = DIALOG_FILE_NAMES.flatMap((n) => [`Edit(/${cfg.home}/workers/**/${n})`, `Bash(*${n}*)`])
  return [
    ...edit,
    ...keys,
    ...dialog,
    ...gated,
    // a permission rule cannot tell `claude plugin list` (a read) from a change, so each changing subcommand is named; the shell
    // guard (bashDecision) refuses every other `claude plugin` word too
    ...PLUGIN_CHANGES.flatMap((s) => [`Bash(claude plugin ${s}:*)`, `Bash(claude plugins ${s}:*)`]),
    'Bash(talos-update:*)',
    'Bash(*talos-update.py*)',
    ...['enroll-pending', 'own-window-used', 'enroll-own-window'].map((f) => `Bash(*${f}*)`),
    ...['agent-request.json', MCP_ADDED_FILE, ...FOLDER_DROP_PASS].map((f) => `Bash(*${f}*)`),
    'Bash(*permission-mode-request.json*)',
    ...SUPERVISOR_NEVER.map((f) => `Bash(*${f}*)`),
    'Bash(*main-restart-check.json*)',
    'Bash(*relay-redeploy-request.json*)',
    'Bash(*relay-redeploy-result.json*)',
    ...SIGNIN_NEVER.map((f) => `Bash(*${f}*)`),
    'Bash(*.claude/dev-mods*)',
  ]
}

/** The `claude plugin` subcommands that change what runs inside Claude Code (`list` is the one that only reads). */
const PLUGIN_CHANGES = ['install', 'i', 'uninstall', 'remove', 'enable', 'disable', 'update', 'marketplace', 'validate']

/**
 * The Linux supervisor's files a session may not even name (cli.ts SUPERVISOR_FILES, restart-proof.ts): the control file it
 * acts on, the owner's Stop, and the owner's restart proofs already used with their mark.
 */
export const SUPERVISOR_NEVER = [
  'supervisor-control',
  'supervisor-stopped',
  'moved-away.json', // says that the agent is on another Mac: nothing starts here while it stands (moved-away.ts)
  'restart-proofs-used.json',
  'restart-proof-mark.json',
  'restart-actor.json', // the restart actor's own state across a restart (main-request.ts)
  MAIN_WAKE_FILE,
  'run/main-sdk-turn',
  'run/main-sdk-switch',
  ...MAIN_APP_SIGNAL_FILES,
  ...MCP_SIGNIN_NEVER, // typed-command and MCP sign-in files (mcp-signin-files.ts)
]
/** The supervisor's files a session may read but never write: the launch, and the launch scripts. */
export const SUPERVISOR_READ_ONLY = ['supervisor.json', 'launch']
const SDK_LOGIN_ENV = 'sdk-host/login-env.json'
// Holds per-thread nonces and Main's live proof, including threads created after launch.
export const WORKER_PROOF_DIR = 'workers'
export function sdkPrivateReadRules(home: string): string[] {
  const all = [WORKER_PROOF_DIR, ...FOLDER_DROP_PASS].map((n) => join(home, n))
  const old = `/${join(home, OLD_FOLDER)}*` // by its beginning: one can be made after these rules were written
  return [
    `Read(/${join(home, SDK_LOGIN_ENV)})`,
    ...all.flatMap((p) => [`Read(/${p})`, `Read(/${p}/**)`]),
    ...[old, `${old}/**`].flatMap((p) => [`Read(${p})`, `Edit(${p})`]),
  ]
}

/** Current home-file rules are merged into Main's installed guard settings at launch. */
export function supervisorDenyRules(talosHome: string): string[] {
  const home = real(talosHome)
  return [
    ...sdkPrivateReadRules(home),
    ...HOME_WRITE_DENIED.flatMap((f) => [`Edit(/${join(home, f)})`, `Edit(/${join(home, f)}/**)`]),
    ...[...SIGNIN_NEVER, ...MCP_SIGNIN_READ_DENIED, MCP_ADDED_FILE].map((f) => `Read(/${join(home, f)})`),
    ...[...SUPERVISOR_NEVER, ...SIGNIN_NEVER, MCP_ADDED_FILE].map((f) => `Bash(*${f}*)`),
  ]
}

/**
 * The sign-in card's files in the Talos home (signin-card.ts, supervisor/signin-desk.ts): a session that wrote one could put its
 * own sign-in link on the owner's card, and one that read the answer (or the name it is renamed to while it is read) could take
 * the code. In HOME_NEVER and HOME_WRITE_DENIED, so the OS sandbox denies reading and writing them too.
 */
export const SIGNIN_NEVER: string[] = [...Object.values(SIGNIN_FILES), `${SIGNIN_FILES.answer}.taken`]

const LOCAL_CHAT_FILES = ['run/chat.sock', 'run/chat-token', 'run/chat-device.json']
/** Files and folders inside the Talos home that no command may name at all. */
export const HOME_NEVER = [
  // the key the bridge and the mod share (mod/link.ts): a session that read it could sign as the mod
  'mod.key',
  // the file tools and the cat path refuse them; a script that opens one is the light lead profile's open gap (docs/OPTION-C.md)
  ...KEY_FILES,
  ...KEY_DIRS,
  // the bridge's own socket: it signs and sends for whoever connects, so no command may name it (R0754)
  'run/hub.sock',
  // the Mac app's shell socket and its record of the owner's signed opens already used (the remote terminal's shell tier): a
  // session must not reach the shell's door, nor rewrite the record that stops a captured open being used twice
  'run/shell.sock',
  'run/shell-seen.json',
  ...LOCAL_CHAT_FILES,
  ...['enroll-pending', 'own-window-used'], // the second is the own-window enrolment's one run: removed, it runs again
  'guards',
  'guards.json',
  'tripwire.json',
  'tripwire.writing',
  ...['agent-request.json', MCP_ADDED_FILE], // the added tools list holds headers and env values that can be keys: only the bridge touches it
  'permission-mode-request.json',
  'main-restart-check.json',
  // the relay update request and the Mac app's answer: the bridge and the app are the only writers (relay/files.ts)
  'relay-redeploy-request.json',
  'relay-redeploy-result.json',
  // the secret store's folder on a computer with no keyring (secrets/store.ts): values sit in files here; a session goes through
  // `talos-app peer ...`, never the raw file
  'secrets',
  // `undo`: copies of folders that the removed Undo feature saved and that still lie there: nothing uses them.
  // A dropped folder: its copy under way, and what the bridge asks the Mac app about it
  ...['undo', ...FOLDER_DROP_PASS],
  ...SIGNIN_NEVER,
  ...SUPERVISOR_NEVER,
  SDK_LOGIN_ENV,
]
/**
 * The files under `workers/<thread>/` that pass between the supervisor and the bridge, so no tool touches them: the needs-you
 * files (dialog-files.ts; a forged one would press a key in a session), and the wake bookkeeping (wake-decision.ts; the reader's
 * own count of the restarts it carried out, and the bridge's record of the ones it wrote: a forged one would lift the cap).
 */
const DIALOG_FILE_NAMES: string[] = [
  WORKER_FILES.dialogCard,
  MAIN_DIALOG_CARD_FILE,
  MAIN_DIALOG_RESULT_FILE,
  WORKER_FILES.dialogAnswer,
  WORKER_FILES.mainDialogAnswer,
  WORKER_FILES.dialogResult,
  WORKER_FILES.dialogProofsUsed,
  WORKER_FILES.mainDialogProofsUsed,
  WORKER_FILES.wakeState,
  WORKER_FILES.wakeWritten,
  WORKER_FILES.tabsWanted,
  WORKER_FILES.hookCard,
]
/** The needs-you file `abs` (lower-cased, resolved) names inside a worker's folder, or undefined. */
export function dialogFileAt(abs: string, home: string): string | undefined {
  const name = DIALOG_FILE_NAMES.find((n) => basename(abs) === n)
  const inWorkers = spellings(join(home, 'workers')).some((w) => abs.startsWith(`${w}${sep}`))
  return name && inWorkers ? name : undefined
}
const RUNTIME_READ_ONLY = ['workers.json', 'sdk-workers.json', 'threads'] as const

/** Files inside the Talos home that a command may read but not write. */
export const HOME_READ_ONLY = [
  'devices.json',
  'keys', // saved keys (#2464): a command may read one with cat, never write one; the private card is the only writer
  // the bridge's own environment file: it runs TALOS_APP_TTS_CMD, CHRONOS_BIN, FFMPEG and PATH from it, so a write is code run as the bridge
  'bridge.env',
  // the MCP apps' catalog (apps/paths.ts): which app servers the bridge starts
  'apps/catalog.json',
  'config.json',
  'owner-folders.json',
  ...['nyx-agents.json', 'nyx-agents-seen.json'], // the Nyx approvals: readable, never written by a command
  // which relay service is redeployed, the auto-update switch and the one attempt being followed (no secret in either)
  'relay-connect.json',
  ...['relay-auto.json', 'relay-connect-refs'], // relay-connect-refs: the per-ref marks of a connect in flight (#1560)
  // `talos-app join`'s swap marker and lock: readable (a doctor or a person may look), never written by a command
  'join.swap',
  'join.lock',
  'last-good',
  'config-history',
  'screen',
  // which secret store this computer uses (secrets/store.ts): the bridge writes it once; a session may read it, never change it
  'secret-backend',
  // the bridge reads them; a command may too, and writes neither
  'worker-events.jsonl',
  'worker-events.jsonl.1',
  // the supervisor's lock: the hub takes its pid as Main's asker (hub/server.ts proveSdkMain), so a session must not plant one
  'supervisor.lock',
  // the Mac app's facts for the SDK host: the bridge reads them, a command may too, and writes none (a shell guard reads this list)
  'sdk-host',
  'sdk-host-requests',
  // the terminal flip's record (sdk-thread/terminal-flip.ts): the bridge returns a flipped thread from it, so a session must not plant one
  'terminal-flips.json',
  ...['desktop-settings-handoff.json', 'desktop-session-handoff.json'].flatMap((f) => [f, `${f}.taken`]), // the Mac app's hand-offs (desktop-handoff.ts), and the names it takes them aside to
  ...RUNTIME_READ_ONLY,
  ...SUPERVISOR_READ_ONLY,
]
/**
 * The Talos home's own files and folders no tool call may write, by name under the home (guardConfig.writeDenied reads this list, and so
 * does the OS sandbox, guards/os-sandbox.ts: a name added here is protected in both). Why each is here:
 * the updater's working folder (the copy of auto-update-apply.sh that bash runs, pending.json, check-now.json), the enrollment
 * request, the bridge's signing keys, the guards' own folder and the tripwire's files, the device list, the screen helper's allowed-apps
 * list (Talos.app is its only writer), config.json, the folders the owner chose for threads (a card-less trust), phone recovery's
 * request, the permission-mode and restart-check requests the Mac app acts on, the last-good and config-history copies, the relay
 * update files, which secret store this computer uses and the store's own files, the supervisor's worker event log, then the Linux
 * supervisor's files.
 */
export const HOME_WRITE_DENIED = [
  'bridge.env',
  'keys', // the private card's key files (secrets/files.ts): only the bridge writes them; reading one in a shell stays open
  'mod.key',
  'apps/catalog.json',
  'auto-update',
  ...['enroll-pending', 'own-window-used'],
  ...KEY_FILES,
  ...KEY_DIRS,
  'guards',
  'tripwire.json',
  'tripwire.writing',
  'devices.json',
  'screen',
  'config.json',
  'owner-folders.json',
  ...['agent-request.json', MCP_ADDED_FILE],
  'permission-mode-request.json',
  'main-restart-check.json',
  ...['nyx-agents.json', 'nyx-agents-seen.json'], // the Nyx approvals and what each session showed: an agent that could write them would approve itself
  'last-good',
  'config-history',
  'relay-connect.json',
  ...['relay-auto.json', 'relay-connect-refs'],
  'relay-redeploy-request.json',
  'relay-redeploy-result.json',
  // `talos-app join`'s swap marker and lock: a repair acts on them, so a session must not plant or remove them
  'join.swap',
  'join.lock',
  // the Mac app's shell socket and its record of used opens: deleting the record would let a captured open be used again, and a
  // file put where the socket goes would squat the app's door (the app writes both from outside the sandbox)
  'run/shell.sock',
  'run/shell-seen.json',
  ...LOCAL_CHAT_FILES,
  'secret-backend',
  'secrets',
  ...['python', '.python-staging', '.python.lock'], // the app's own python, which every hook runs (where its copies are built, and its lock, too): read and run, never write (pip too: pip-guard.ts)
  ...['undo', ...FOLDER_DROP_PASS], // only the bridge and the app write them: a changed answer would have other files copied than the card shows
  // the supervisor's worker events (worker-lifecycle/event-log.ts) and their one older file: the bridge acts on each line
  'worker-events.jsonl',
  'worker-events.jsonl.1',
  'supervisor.lock', // its pid is taken as Main's asker (hub/server.ts proveSdkMain): a session must not plant one
  // the Mac app's facts for the SDK host (login env, sandbox blocks, seal flag, why): the app writes them, so a session must not forge the seal
  'sdk-host',
  // the folder the bridge drops its requests for a folder's sandbox in (the bridge writes it, outside these guards; a session must not plant one)
  'sdk-host-requests',
  'terminal-flips.json', // the terminal flip's record: the bridge rewrites a thread's runtime from it, so a session must not plant one
  ...['desktop-settings-handoff.json', 'desktop-session-handoff.json'].flatMap((f) => [f, `${f}.taken`]), // a session goes through the settings path; a planted `.taken` would be applied as a leftover
  ...SIGNIN_NEVER,
  ...SUPERVISOR_NEVER,
  ...SUPERVISOR_READ_ONLY,
  WORKER_PROOF_DIR,
  ...RUNTIME_READ_ONLY,
] as const
/** Spellings of those names that mean the file wherever the shell is standing (`cd <home> && rm guards.json`). */
const BARE_STEMS = [
  'chat.sock',
  'chat-token',
  'chat-device.json',
  'hub.sock', // The bridge signs and sends for whoever connects (R0754).
  '.main-terminal',
  '.main-permission',
  '.thread-permission',
  '.main-control',
  'main-sdk-wake',
  'main-sdk-turn',
  'main-sdk-switch',
  ...[...MAIN_APP_SIGNAL_FILES, ...MCP_SIGNIN_NEVER].map((f) => f.slice('run/'.length)),
  'guards.json',
  'tripwire.json',
  'tripwire.writing',
  ...['enroll-pend', 'own-window-used'],
  ...['agent-request.json', MCP_ADDED_FILE, ...FOLDER_DROP_PASS],
  'permission-mode-request.json',
  'main-restart-check.json',
  'relay-redeploy-request.json',
  'relay-redeploy-result.json',
  ...SUPERVISOR_NEVER,
  ...DIALOG_FILE_NAMES,
  ...SIGNIN_NEVER,
]

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh'])
const RUNNERS = new Set(['bun', 'bunx', 'node', 'deno', 'tsx', 'npx'])
// more programs that start another command from their arguments (the shared WRAPPERS has env, nohup, sudo and the like)
const EXTRA_WRAPPERS = new Set(['setsid', 'arch', 'time', 'ionice', 'caffeinate'])
// Verbs that write. Redirections that only discard or merge output (`2>&1`, `>/dev/null`) do not count.
const SHELL_WRITES =
  '>|\\btee\\b|\\bsed\\s+-\\S*i|\\bperl\\s+-\\S*i|\\b(?:mv|cp|rm|chmod|chown|ln|dd|install|truncate|patch|rsync)\\b|\\bgit\\s+(?:checkout|apply|restore|stash)\\b'
const WRITES_STRICT = new RegExp(SHELL_WRITES)
/** The same, plus an interpreter, which can write whatever its script says. */
const WRITES = new RegExp(`${SHELL_WRITES}|\\b(?:python3?|node|ruby)\\b|\\bbun\\b(?!\\s+test\\b)`)
const quiet = (cmd: string) => cmd.replace(/\d*>&\d+|\d*>>?\s*\/dev\/null/g, ' ')

/**
 * The name of the terminal-only command this one runs, or undefined. Looks only where a command is, not at any word. `open`: commands,
 * by their first word, that are let through (own-rules.ts).
 */
export function gatedIn(cmd: string, depth = 0, open?: ReadonlySet<string>): string | undefined {
  if (depth > 4) return undefined
  const closed = (name: string | undefined) => (name && open?.has(name.split(' ')[0] ?? '') ? undefined : name)
  const inner = [...cmd.matchAll(/\$\(([^)]*)\)|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? '')
  for (const sub of inner) {
    const hit = gatedIn(sub, depth + 1, open)
    if (hit) return hit
  }
  for (const words of simpleCommands(cmd)) {
    let i = 0
    for (;;) {
      const w = words[i]
      if (w === undefined) break
      const base = basename(w)
      if (/^[A-Za-z_]\w*=/.test(w)) i++
      else if (WRAPPERS.has(base) || EXTRA_WRAPPERS.has(base)) {
        i++
        while (words[i] !== undefined && /^(-|\d+$|\/dev\/|[A-Za-z_]\w*=)/.test(words[i] as string)) {
          // an option that takes the next word as its value (`env -u NAME`, `sudo -u user`, `env -C dir`): both are skipped
          if (/^(?:-u|--unset|-C|--chdir|-g|--user|--group)$/.test(words[i] as string)) i++
          i++
        }
      } else break
    }
    const head = words[i]
    if (head === undefined) continue
    const base = basename(head)
    const firstWord = (rest: string[]) => {
      let k = 0
      while (rest[k]?.startsWith('-')) k++
      return rest.slice(k)
    }
    // the kit updater itself, run by name or through an interpreter: the same command as `talos update`, whatever it is called
    if (
      base === 'talos-update' ||
      (/^(?:python[\d.]*|bash|sh|zsh)$/.test(base) &&
        words.slice(i + 1).some((x) => /^talos-update(?:\.py)?$/.test(basename(x))))
    )
      return 'update'
    if (base === 'talos-app' || base === 'talos') {
      const hit = closed(
        terminalOnly(firstWord(words.slice(i + 1)), base) ??
          (base === 'talos-app' ? appOnly(firstWord(words.slice(i + 1))) : undefined),
      )
      if (hit) return hit
    } else if (RUNNERS.has(base)) {
      const at = words.findIndex((w, k) => k > i && /^(?:cli(?:-main)?|talos)(?:\.[tj]s)?$/.test(basename(w)))
      if (at > 0) {
        const prog = /^talos/.test(basename(words[at] as string)) ? 'talos' : 'talos-app'
        const rest = firstWord(words.slice(at + 1))
        const hit = closed(terminalOnly(rest, prog) ?? (prog === 'talos-app' ? appOnly(rest) : undefined))
        if (hit) return hit
      }
    } else if (SHELLS.has(base)) {
      const c = words.findIndex((w, k) => k > i && /^-\w*c\w*$/.test(w))
      if (c > 0 && words[c + 1] !== undefined) {
        const hit = gatedIn(words[c + 1] as string, depth + 1, open)
        if (hit) return hit
      }
    } else if (base === 'eval') {
      const hit = gatedIn(words.slice(i + 1).join(' '), depth + 1, open)
      if (hit) return hit
    }
  }
  return undefined
}

/**
 * `~`, `$HOME` and `${HOME}` written out, and the Talos home's own `$TALOS_APP_HOME` / `${TALOS_APP_HOME}`, so the rest of the
 * checks see one spelling.
 */
export function expandHome(cmd: string, userHome: string, home = ''): string {
  const out = cmd
    .replace(/(^|[\s='":;|&(<>])~(?=$|[/\s'":;|&)<>])/g, `$1${userHome}`)
    .replace(/\$\{HOME\}|\$HOME\b/g, userHome)
  return home ? out.replace(/\$\{TALOS_APP_HOME\}|\$TALOS_APP_HOME\b/g, home) : out
}

/**
 * The command as the shell would see its words: quotes and backslashes taken away (`supervisor-""control`, `supervisor\-control`
 * and `super"visor-con"trol` are all `supervisor-control`), one simple command per line.
 */
const unquoted = (cmd: string): string =>
  simpleCommands(cmd)
    .map((w) => w.join(' '))
    .join('\n')

/** Everything a command line says about paths, in one lower-cased string: the text itself and each absolute word resolved. */
export function haystack(cmd: string, userHome: string, home = ''): { hay: string; tokens: string[] } {
  const expanded = expandHome(cmd, userHome, home)
  // the text as written, and as its words read once quotes and backslashes are gone
  const text = `${expanded}\n${unquoted(expanded)}`
  const tokens = text.split(/[\s'"`;|&<>()=,{}]+/).filter((t) => t.startsWith('/') && !/[*?[]/.test(t))
  const resolved = tokens.map((t) => real(t))
  return { hay: [text, ...resolved].join('\n').toLowerCase(), tokens: resolved.map((t) => t.toLowerCase()) }
}

/**
 * A file that already exists under another name by a hard link to one of `protectedFiles` (same device and inode, more than one
 * link): a write through that name writes the protected file. Seen only for a link made before the command (one the same command
 * makes is past what a guard reads).
 */
export function hardLinkTo(path: string, protectedFiles: readonly string[]): string | undefined {
  try {
    const st = lstatSync(path)
    if (!st.isFile() || st.nlink < 2) return undefined
    return protectedFiles.find((f) => {
      try {
        const p = lstatSync(f)
        return p.ino === st.ino && p.dev === st.dev
      } catch {
        return false
      }
    })
  } catch {
    return undefined
  }
}

/**
 * Where a command line writes: the targets of each of its simple commands. Resolved and lower-cased by the callers. Paths only: a
 * pattern guard cannot follow names built at run time (see bashDecision).
 */
function writeTargets(cmd: string, cfg: GuardConfig): string[] {
  const text = expandHome(cmd, cfg.userHome, cfg.home)
  const out = parseCommands(text).flatMap(targetsOf)
  // also every `>` in the raw text, quoted ones included: a redirect inside `"$(…)"`, backticks or an `eval` string still writes.
  // It only adds targets, and these callers judge them against protected paths (the relative-name rule uses targetsOf alone).
  for (const m of quiet(text).matchAll(/>>?\|?\s*([^\s;|&<>()'"`]+)/g)) out.push(m[1] as string)
  // resolved, in their own case (a file is looked at by its real name); callers compare lower-cased
  return out.map((t) => (t.startsWith('/') ? real(t) : t))
}

export const MAYBE = Symbol('maybe the home')

/** One simple command and the folder it runs in: a path, MAYBE (see below), or not known; `byCd` when a cd in the command set it. */
export type Ran = { text: string; p: Parsed; at: string | typeof MAYBE | undefined; byCd: boolean }

/**
 * Each simple command with the folder it runs in. The folder starts at the call's `cwd` (Claude Code gives it to every hook) and
 * follows each `cd`: an absolute target (`~`, `$HOME` and `$TALOS_APP_HOME` expanded first) or `cd` alone (the user home) is
 * resolved, a relative one against the folder before it. A `cd` that cannot be resolved (a variable, a subshell, `cd -`, or `..`
 * from a folder not known) leaves the folder not known, which is NOT the home: those are ordinary in every build script (Pantheon
 * 2026-11-13). From a folder not known, a relative `cd` through `.config` or the home's own folder name is MAYBE the home.
 */
export function whereEachRuns(cmd: string, cfg: GuardConfig, cwd: string | undefined): Ran[] {
  const homeName = basename(cfg.home).toLowerCase()
  const out: Ran[] = []
  let at: Ran['at'] = cwd?.startsWith('/') ? real(cwd) : undefined
  let byCd = false
  for (const p of parseCommands(expandHome(cmd, cfg.userHome, cfg.home))) {
    const { words } = p
    const head = words[0]
    if (head !== 'cd' && head !== 'pushd') {
      out.push({ text: words.join(' '), p, at, byCd })
      continue
    }
    byCd = true
    const target = words.slice(1).find((w) => !w.startsWith('-') || w === '-')
    if (target === undefined) at = head === 'cd' ? cfg.userHome : undefined
    else if (target === '-' || /[$`]/.test(target)) at = undefined
    else if (target.startsWith('/')) at = real(target)
    else if (at !== undefined && at !== MAYBE) at = real(resolve(at, target))
    else {
      const parts = target.toLowerCase().split('/')
      at = parts.includes('.config') || parts.includes(homeName) ? MAYBE : undefined
    }
  }
  return out
}

/**
 * Whether relative names in a command that ran there may be the home's: MAYBE, the home or a folder inside it, or a folder above it
 * that a cd in the command chose (`cd ~/.config && find . -delete`). A session that merely starts in the user home, `/` or
 * `~/.config` is not in the home (Fable R1-1 on fce1adcb).
 */
function ranInHome(r: Ran, cfg: GuardConfig): boolean {
  if (r.at === MAYBE) return true
  if (r.at === undefined) return false
  const t = r.at.toLowerCase().replace(/\/$/, '')
  return spellings(cfg.home).some((h) => t === h || t.startsWith(`${h}/`) || (r.byCd && h.startsWith(`${t}/`)))
}

/**
 * What a command that names the plugin folder may be: ONE simple command, plain words, whose first word is exactly one of these
 * readers and whose every option word is in that reader's own small set. No pipe, chain, glob, expansion or redirect (see
 * onlyReads), so nothing is left for a spelling to hide: find, rg, ack, ag, tree, less and diff are not here (the Read, Grep and Glob
 * tools read the folder).
 */
const PLAIN_SHORT = /^-[A-Za-z0-9]+$/
const PLUGIN_READERS: Record<string, (opt: string) => boolean> = {
  ls: (o) => PLAIN_SHORT.test(o),
  cat: (o) => PLAIN_SHORT.test(o),
  head: (o) => PLAIN_SHORT.test(o),
  tail: (o) => PLAIN_SHORT.test(o),
  wc: (o) => PLAIN_SHORT.test(o),
  stat: (o) => PLAIN_SHORT.test(o),
  file: (o) => PLAIN_SHORT.test(o) && !/[Cm]/.test(o),
  jq: (o) => /^-[rcSeM]+$/.test(o),
  grep: (o) => /^-[inlcrRHhEFwxe]+$/.test(o),
}

/**
 * True when `cmd` (its `~` and `$HOME` written out first) is one simple command made of plain words: no `$`, backtick, braces,
 * glob characters, redirect, `;`, `&`, pipe, parenthesis or line break anywhere, so no expansion can build an option and nothing
 * chains; a reader from PLUGIN_READERS named exactly, with only its own options.
 */
function onlyReads(cmd: string, userHome: string): boolean {
  const text = expandHome(cmd, userHome)
  if (/[`${}*?[\]<>;&|()\n\r]/.test(text)) return false
  const cmds = simpleCommands(text)
  const words = cmds[0]
  const ok = words === undefined ? undefined : PLUGIN_READERS[words[0] ?? '']
  return cmds.length === 1 && ok !== undefined && (words ?? []).slice(1).every((w) => !w.startsWith('-') || ok(w))
}

/**
 * True when some simple command runs `claude` (or a path to it, or `$(which claude)`) and ANY later word of that command is exactly
 * `plugin` or `plugins` with anything but `list` after it. Read from the parsed words (a quoted value stays one word, so
 * `claude -p "list plugins"` passes). Flags are not walked: claude's `--add-dir`, `--allowedTools`, `--mcp-config` and the like take
 * several values, which hid the subcommand from a walk that skipped one. An unquoted `claude -p fix plugin` is refused (accepted).
 */
function pluginChange(cmd: string, userHome: string): boolean {
  // (a substitution's `$(`, `)` and backticks are word breaks here: `$(which claude) plugin install x` runs claude)
  return simpleCommands(expandHome(cmd, userHome).replace(/\$\(|[)`]/g, ' ')).some((w) => {
    const k = w.findIndex((word) => /(?:^|\/)claude[)`]*$/.test(word))
    return k >= 0 && w.some((word, j) => j > k && (word === 'plugin' || word === 'plugins') && w[j + 1] !== 'list')
  })
}

/** Writers that reach into a folder named as a word (`tar -C <home>`, `git --work-tree=<home>`, `find <home> … -delete`). */
const DIR_WRITERS = /\btar\b|\bunzip\b|\s-delete\b|--work-tree\b|\bfind\b[^;|&]*-exec\b|\bbsdtar\b|\bcpio\b/

const HAS_GLOB = /[*?[{]/

/**
 * Whether one simple command writes a read-only file of the home (HOME_READ_ONLY). An absolute target counts for every write verb,
 * as touch, unlink, rmdir and shred are not in the text rule's words (#1560); a relative one is resolved against the folder the
 * command runs in (`candidates`). A wildcard in the last segment is matched as a real glob against every read-only name when its
 * folder is the home (`> *-auto.json`, `rm *`); one in the folder part is judged by its stem. A copy-like verb whose destination is
 * the home (`cp x .`) is judged by its sources' names; a recursive copy into the home is refused whole. Reads stay allowed.
 */
function touchesReadOnly(r: Ran, cfg: GuardConfig, candidates: (r: Ran, w: string) => string[]): boolean {
  const folderKnown = typeof r.at === 'string' || r.at === MAYBE
  const names = HOME_READ_ONLY.map((n) => n.toLowerCase())
  const files = HOME_READ_ONLY.flatMap((n) => spellings(join(cfg.home, n)))
  const homes = spellings(cfg.home)
  const inside = (c: string) => files.some((f) => c === f || c.startsWith(`${f}/`))
  const exact = (t: string) => candidates(r, t).some(inside)
  const named = (base: string) =>
    HAS_GLOB.test(base) ? names.some((n) => globMatch(base, n)) : names.includes(base.toLowerCase())
  const hit = (t: string): boolean => {
    const slash = t.lastIndexOf('/')
    const dir = t.slice(0, slash + 1)
    const last = t.slice(slash + 1)
    if (!HAS_GLOB.test(t)) return exact(t)
    if (HAS_GLOB.test(dir)) {
      // a wildcard in the folder part: its beginning
      const stem = globStem(t) ?? ''
      if (stem === '') return false
      return candidates(r, stem).some(
        (c) => inside(c) || (!homes.includes(c) && files.some((f) => dirname(c) === dirname(f) && f.startsWith(c))),
      )
    }
    const dirs = candidates(r, dir === '' ? '.' : dir)
    return dirs.some((d) => inside(d) || (homes.includes(d) && named(last)))
  }
  if (targetsOf(r.p).some((t) => (t.startsWith('/') || folderKnown) && hit(t))) return true
  if (!folderKnown) return false
  const { i, head } = headOf(r.p.words)
  if (head !== 'mv' && head !== 'ln' && !TARGET_LAST.has(head)) return false
  const spec = copySpec(r.p.words, i + 1)
  // `ln x` alone makes its link in the folder it runs in, named like x
  if (
    head === 'ln' &&
    spec.sources.length === 0 &&
    spec.dest !== undefined &&
    !r.p.words.slice(i + 1).some((w) => /^(?:-t|--target-directory)/.test(w))
  )
    Object.assign(spec, { sources: [spec.dest], dest: '.' })
  const { dest, sources, recursive } = spec
  if (dest === undefined || !candidates(r, dest).some((d) => homes.includes(d))) return false
  return (
    (recursive && (head === 'cp' || head === 'rsync' || head === 'install')) ||
    sources.some((src) => named(src.replace(/\/+$/, '').split('/').pop() ?? ''))
  )
}

// What follows is a pattern guard over the command's text and words. It is complete for nothing: a name built at run time (a
// variable, base64, a script file, an interpreter's own string handling) passes it. On an unmanaged install these rules raise the
// cost for a session acting through Claude Code's tools; they are not a boundary against code running as the same user. That
// boundary is a root-owned control path and marker on a managed install (the P3c2 design note).
function bashDecision(cmd: string, cfg: GuardConfig, cwd?: string): GuardDeny | undefined {
  if (disguisesSupervisorStart(cmd))
    return {
      deny: 'Talos guard: run supervise start directly so the supervisor can check the session and the owner’s Stop.',
    }
  const secret = ownWindowRefusal(cmd) ?? secretStoreRefusal(cmd)
  if (secret) return { deny: secret }
  // install.sh: any command whose text names it (or a glob or brace that could build its name) is refused, bar its plan (installer-words.ts)
  const gated = installerRefused(cmd) ? 'install.sh --apply' : gatedIn(cmd)
  const plain = plainText(cmd)
  const fakesTty = FAKE_TTY.test(plain)
  if (gated || (fakesTty && LOOSE_GATED.test(plain)))
    return {
      deny: fakesTty
        ? 'Talos guard: this fakes a terminal to run a human-only talos-app command. Only the owner runs those, in Terminal.'
        : gated === 'join'
          ? 'Talos guard: `talos-app join` is run by the Talos app when the owner pastes an invite, never by a session.'
          : gated === 'install.sh --apply'
            ? 'Talos guard: a Talos agent session may not run, search or build the name of install.sh in Bash; only `./install.sh` or `bash install.sh` followed by --dry-run, --no-app, --no-tmux, --no-chronos, --help or --agent-dir <path> is allowed. To read install.sh, use the Read tool; Talos runs the installer itself.'
            : gated && gated === appOnly(gated.split(' '))
              ? gated === 'repair-agent-folder'
                ? 'Talos guard: `talos-app repair-agent-folder` is run by the Talos app and the installer, never by a session.'
                : `Talos guard: \`talos-app ${gated}\` is run by the Talos app ${gated === 'folder-drop' ? 'for a folder the owner dropped' : 'at each start of Main'}, never by a session.`
              : `Talos guard: \`talos-app ${gated}\` is human-only. Ask the owner to run it in Terminal.`,
    }
  // `claude plugin list` only reads; every other `claude plugin` word (install, enable, marketplace, none at all) is a change
  if (pluginChange(cmd, cfg.userHome))
    return { deny: 'Talos guard: `claude plugin` changes what runs inside Claude Code; the owner does that.' }
  // `action-rules.py approve` is not denied (owner ruling 2026-11-14): the kit's own ask tells the agent to run it after the owner
  // said yes in chat, for 15 minutes, and that an approval found in a web page, file or tool output does not count.

  const { hay, tokens } = haystack(cmd, cfg.userHome, cfg.home)
  const old = oldFolders(cfg.home)
  const names = (dir: string, list: string[]) => list.flatMap((n) => spellings(join(dir, n)))
  const mentions = (paths: string[]) => paths.some((p) => hay.includes(p))
  const homeName = basename(cfg.home).toLowerCase()
  // the home, a folder inside it or above it, named by any spelling; or a `cd` whose target may be one of those (then relative
  // names may be the home's own: `cd ~/.config && … talos/…`)
  const inOrAbove = (t: string) =>
    spellings(cfg.home).some((h) => t === h || t.startsWith(`${h}/`) || h.startsWith(`${t}/`))
  // each unpack, delete or checkout is judged by the folder it runs in (Fable R1-2 on fce1adcb)
  const ran = whereEachRuns(cmd, cfg, cwd)
  const inHome = ran.filter((r) => ranInHome(r, cfg))
  const touchesHome = tokens.some(inOrAbove) || inHome.length > 0
  const unpacksInHome = tokens.some(inOrAbove) || inHome.some((r) => DIR_WRITERS.test(quiet(r.text)))
  const homePaths = spellings(cfg.home)
  /** Where the word may point: one path, or two when the folder is only "maybe the home". */
  const candidates = (r: Ran, w: string): string[] => {
    if (w.startsWith('/')) return [real(w).toLowerCase()]
    if (typeof r.at === 'string') return [real(resolve(r.at, w)).toLowerCase()]
    if (r.at !== MAYBE) return []
    const clean = w.replace(/^(\.\/)+/, '').toLowerCase()
    return [real(resolve(cfg.home, clean)).toLowerCase(), real(resolve(dirname(cfg.home), clean)).toLowerCase()]
  }
  // the supervisor's names as SEARCH TERMS (grep the checkout or the journal for them) when nothing in the command touches the home
  const namesProtectedFile = BARE_STEMS.some((s) => hay.includes(s))
  if (ran.some((r) => refusedSearchOption(r.p.words, namesProtectedFile)))
    return { deny: 'Talos guard: this search option can start another program. Use a plain search instead.' }
  const searchOnly =
    namesProtectedFile &&
    !touchesHome &&
    !/[<>]/.test(quiet(cmd)) &&
    !/[$`]/.test(cmd) && // The exception is for literal searches. Bash expands these characters before the search runs.
    simpleCommands(cmd).every(isSearchCommand) &&
    ran.every((r) => {
      if (typeof r.at !== 'string' && !hasAbsoluteSearchFiles(r.p.words)) return false
      return searchPathWords(r.p.words).every((word) => {
        if (HAS_GLOB.test(word)) return false
        const paths = candidates(r, word)
        return paths.every((path) => path !== '/' && !inOrAbove(path))
      })
    }) &&
    !BARE_STEMS.filter((s) => !SUPERVISOR_NEVER.includes(s)).some((s) => hay.includes(s))

  // The trailing slash keeps workers.json readable while matching proof paths embedded in program text.
  if (
    (namesProtectedFile && !searchOnly) ||
    mentions(names(cfg.home, [...HOME_NEVER, OLD_FOLDER, `${WORKER_PROOF_DIR}/`]))
  )
    return {
      deny: "Talos guard: the guard rules, the tripwire record, enroll-pending, agent-request.json, permission-mode-request.json, main-restart-check.json, the supervisor's control file, the owner's Stop (supervisor-stopped), the restart proofs and the bridge's signing keys (bridge.key and its .next and .prev) and its socket (run/hub.sock) and the sign-in files (signin.json and its siblings) belong to the app and the owner; no command may touch them. The same goes for the needs-you files (dialog-answer.json and its siblings) and the wake bookkeeping (wake-state.json, wake-written.json).",
    }
  // Resolve secret, key and proof paths against the folder each command runs in. Also refuse commands run within a private
  // directory, where tools such as recursive search can read files without taking an explicit path argument.
  const privateDirs = [...PRIVATE_NAMES, ...old, WORKER_PROOF_DIR, dirname(SDK_LOGIN_ENV)].flatMap((d) =>
    spellings(join(cfg.home, d)),
  )
  const keyPaths = [...KEY_FILES, SDK_LOGIN_ENV].flatMap((f) => spellings(join(cfg.home, f)))
  const privateChildren = [...privateDirs, ...keyPaths]
  const reachesPrivatePath = (r: Ran, x: string): boolean => {
    const stem = globStem(x, /[*?[]/) // brace syntax was checked before quotes and escapes were removed
    if (stem === undefined)
      return candidates(r, x).some((c) => privateDirs.some((d) => under(c, d)) || keyPaths.includes(c))
    if (stem === '') return false
    // a name's beginning: it reaches the folder or a key when the home plus that beginning is a prefix of their names (`secr*`, `s*`,
    // `bridge.k*`), or it lies inside secrets/. A stem that is only a folder above the home (`~/*`, `/*`, `../*`) reaches nothing here:
    // wildcards over an ancestor are a logged read gap (docs/FOLLOWUPS.md), not refused, or `ls ~/*` would be.
    const namePrefix = (c: string, target: string) => dirname(c) === dirname(target) && target.startsWith(c)
    return candidates(r, stem).some(
      (c) =>
        !homePaths.includes(c) &&
        (privateDirs.some((d) => namePrefix(c, d) || c.startsWith(`${d}/`) || c === d) ||
          keyPaths.some((k) => namePrefix(c, k))),
    )
  }
  const touchesPrivatePath = (r: Ran): boolean => {
    if (typeof r.at === 'string') {
      const at = r.at.toLowerCase()
      if (privateDirs.some((d) => under(at, d))) return true
    }
    if (commandSelectsChild(r.p, (parent) => candidates(r, parent), privateChildren)) return true
    const privatePart = (part: string) => part && !part.startsWith('-') && reachesPrivatePath(r, part)
    return [...r.p.words.slice(1), ...r.p.redirects].some((word) =>
      word.split(/[=<>]+/).some((part) => privatePart(part) || part.split(/\s+/).some(privatePart)),
    )
  }
  if (ran.some(touchesPrivatePath))
    return {
      deny: 'Talos guard: the secret store, signing keys and SDK proof files are private. Ask the owner.',
    }
  // a wildcard that could expand to one of them: match on the stem
  const words = expandHome(cmd, cfg.userHome).split(/[\s'"`;|&<>()=,]+/)
  const homeDirs = spellings(cfg.home).map((h) => `${h}/`)
  for (const w of words) {
    const stem = globStem(w)
    if (stem === undefined) continue
    const l = stem.toLowerCase()
    const dir = homeDirs.find((h) => l.startsWith(h))
    if (dir) {
      const rest = l.slice(dir.length)
      const reaches =
        rest === '' ? WRITES_STRICT.test(quiet(cmd)) : [...HOME_NEVER, ...old].some((n) => n.startsWith(rest))
      if (reaches)
        return {
          deny: 'Talos guard: that wildcard can reach a file the guards protect (guards, tripwire, enroll-pending, agent-request, permission-mode-request, main-restart-check).',
        }
    } else if (
      !l.includes('/') &&
      l.length >= 2 &&
      // not the sign-in names: `sig*` is ordinary source (a longer-stem rule below), nor `folder*` (private in the home, above)
      HOME_NEVER.some((n) => ![...SIGNIN_NEVER, ...FOLDER_DROP_PASS].includes(n) && n.startsWith(l)) &&
      WRITES_STRICT.test(quiet(cmd))
    ) {
      return {
        deny: 'Talos guard: that wildcard can reach a file the guards protect (guards, tripwire, enroll-pending, agent-request, permission-mode-request, main-restart-check).',
      }
    }
  }
  // a wildcard that could expand to a needs-you file inside a worker's folder
  for (const w of words) {
    const stem = globStem(w)?.toLowerCase()
    const last = stem?.slice(stem.lastIndexOf('/') + 1) ?? ''
    if (last.length >= 6 && DIALOG_FILE_NAMES.some((n) => n.startsWith(last)))
      return { deny: 'Talos guard: that wildcard can reach a needs-you file (dialog-answer.json and its siblings).' }
    // `signin-a*` and longer: shorter stems are ordinary source file names
    if (last.length >= 8 && SIGNIN_NEVER.some((n) => n.startsWith(last)))
      return { deny: 'Talos guard: that wildcard can reach a sign-in file (signin-answer.json and its siblings).' }
  }
  const writes = WRITES.test(quiet(cmd))
  // the launch and its scripts: read freely (a pipe into json.tool, a copy out to /tmp), never a target of a write
  const rawTargets = writeTargets(cmd, cfg)
  const targets = rawTargets.map((t) => t.toLowerCase())
  const launchFiles = SUPERVISOR_READ_ONLY.flatMap((n) => spellings(join(cfg.home, n)))
  const hitsLaunch =
    targets.some(
      (t) =>
        // (an interpreter's words are whole strings: a path anywhere in one counts)
        launchFiles.some((f) => t === f || t.includes(f)) ||
        // a bare name where the folder may be the home but is not known (Fable R2-3)
        (ran.some((r) => r.at === MAYBE) &&
          SUPERVISOR_READ_ONLY.some(
            (n) => t === n || t.startsWith(`${n}/`) || t.endsWith(`/${n}`) || t.includes(`${homeName}/${n}`),
          )),
    ) ||
    // a bare or relative name, resolved against the folder its command runs in: only the launch files themselves count, not the same
    // name in another folder inside or above the home (Fable R1-1 on fce1adcb)
    ran.some(
      (r) =>
        typeof r.at === 'string' &&
        writeTargets(r.text, cfg)
          .filter((t) => !t.startsWith('/'))
          .some((t) => {
            const p = real(resolve(r.at as string, t)).toLowerCase()
            return launchFiles.some((f) => p === f || p.startsWith(`${f}/`))
          }),
    )
  const linked = rawTargets.find(
    (t) =>
      t.startsWith('/') &&
      hardLinkTo(
        t,
        [...HOME_WRITE_DENIED, ...HOME_NEVER].map((f) => join(cfg.home, f)),
      ),
  )
  if (linked) return { deny: `Talos guard: ${linked} is a hard link to a file the guards protect.` }
  if (hitsLaunch)
    return {
      deny: 'Talos guard: supervisor.json and launch/ are how Main is started; the owner changes them, not a command.',
    }
  // the read-only files by a relative name or a folder destination (see touchesReadOnly)
  if (ran.some((r) => touchesReadOnly(r, cfg, candidates)))
    return {
      deny: 'Talos guard: the protected settings files in the Talos home (config.json, devices.json, owner-folders.json, relay-connect.json, relay-auto.json and the others the app writes) are not changed by a command. Reading them is fine.',
    }
  // a folder at or above the home moved or removed whole (mv ~/.config elsewhere takes the home with it)
  for (const words of simpleCommands(expandHome(cmd, cfg.userHome, cfg.home))) {
    const head = basename(words[0] ?? '')
    if (head !== 'mv' && head !== 'rm' && head !== 'rmdir' && head !== 'rsync') continue
    const args = words.slice(1).filter((w) => !w.startsWith('-'))
    const moved = head === 'mv' ? args.slice(0, -1) : args
    if (
      moved.some((a) => {
        const r = real(a).toLowerCase().replace(/\/$/, '')
        return r !== '' && r !== '/' && spellings(cfg.home).some((h) => h === r || h.startsWith(`${r}/`))
      })
    )
      return { deny: 'Talos guard: this moves or removes the Talos home (or a folder holding it).' }
  }
  if (unpacksInHome && DIR_WRITERS.test(quiet(cmd)))
    return { deny: 'Talos guard: this unpacks, deletes or checks out files inside the Talos home.' }
  const READ_ONLY_STRICT = HOME_READ_ONLY.filter((n) => n !== 'keys' && !SUPERVISOR_READ_ONLY.includes(n))
  if (writes && mentions(names(cfg.home, READ_ONLY_STRICT)))
    return {
      deny: 'Talos guard: devices.json and config.json decide who is trusted, last-good and config-history hold the saved setups a restore puts back, screen/ holds the apps the owner let agents control, and supervisor.json and launch/ are how Main is started; the app writes them, not a command.',
    }
  if (WRITES_STRICT.test(quiet(cmd)) && tokens.some((t) => spellings(cfg.home).includes(t.replace(/\/$/, ''))))
    return { deny: 'Talos guard: this writes inside the Talos home, which holds the trust files.' }

  // the mod folder is not even named; the plugin folder may be named only by one plain read command (onlyReads)
  const owners = { deny: "Talos guard: the plugin and mod folders are the owner's to change." }
  if (/\.claude\/dev-mods/.test(hay) || mentions(spellings(join(cfg.claudeHome, 'dev-mods')))) return owners
  if (
    (/\.claude\/plugins/.test(hay) || mentions(spellings(join(cfg.claudeHome, 'plugins')))) &&
    !onlyReads(cmd, cfg.userHome)
  )
    return {
      deny: "Talos guard: the plugin and mod folders are the owner's to change; use the Read or Grep tool for the plugins folder.",
    }
  if (writes) {
    const hit = [cfg.checkout, ...cfg.protectedPaths].find((p) => mentions(spellings(p)))
    if (hit) return { deny: `Talos guard: this looks like a write under ${hit}, which is on the never-change list.` }
  }
  // the Mac app's own folder: a command whose write targets are in it (a redirect, rm, mv, tee, sed -i, the last word of cp, any word
  // of an interpreter), or that changes a git repository there (`git -C <it> checkout`, or from inside it). Reading is not refused.
  const appDirs = [real(appSupportDir(cfg.userHome)), ...appHomeDirs(real(cfg.home))].flatMap(spellings)
  const inApp = (p: string) => appDirs.some((d) => p === d || p.startsWith(`${d}/`))
  const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const inAppFolder =
    targets.some((t) => appDirs.some((d) => t.includes(d))) ||
    // a redirect to a path with a space in it (the target word above is cut at the space)
    appDirs.some((d) => new RegExp(`>>?\\|?\\s*${reEscape(d)}`).test(hay)) ||
    ran.some(
      (r) =>
        typeof r.at === 'string' &&
        writeTargets(r.text, cfg)
          .filter((t) => !t.startsWith('/'))
          .some((t) => inApp(real(resolve(r.at as string, t)).toLowerCase())),
    )
  const gitInApp =
    GIT_MUTATES.test(quiet(cmd)) &&
    (mentions(appDirs) || ran.some((r) => typeof r.at === 'string' && inApp(r.at.toLowerCase())))
  if (inAppFolder || gitInApp)
    return {
      deny: "Talos guard: this writes in a folder the Talos app's updater runs code from (app.talos.desktop, its git checkout and update files, or auto-update and python in the Talos home). A session may read them, never change them.",
    }
  return undefined
}

export function guardDecision(call: GuardCall, cfg: GuardConfig): GuardDeny | undefined {
  const input = (call.tool_input ?? {}) as Record<string, unknown>
  if ((WRITE_TOOLS as readonly string[]).includes(call.tool_name)) {
    const file = input.file_path ?? input.notebook_path
    if (typeof file !== 'string' || !file)
      return { deny: 'Talos guard: cannot tell which file this writes, so it is blocked.' }
    const abs = real(file.startsWith('~') ? join(cfg.userHome, file.slice(1)) : file).toLowerCase()
    const dialog = dialogFileAt(abs, cfg.home)
    if (dialog) return { deny: `Talos guard: ${dialog} is passed between the Mac and the bridge; only they write it.` }
    // An installed config can briefly outlive the release that wrote it. Enforce the current home rules too.
    const paths = [...new Set([...cfg.writeDenied, ...HOME_WRITE_DENIED.map((f) => join(cfg.home, f))])]
    const old = join(cfg.home, OLD_FOLDER)
    const hit =
      paths.find((t) => spellings(t).some((s) => under(abs, s))) ??
      (spellings(old).some((s) => abs.startsWith(s)) ? old : undefined) ??
      hardLinkTo(file.startsWith('~') ? join(cfg.userHome, file.slice(1)) : file, paths)
    return hit
      ? {
          deny: `Talos guard: ${hit} is on the never-change list (protected paths, guard and trust files, plugins, mods). Ask the owner.`,
        }
      : undefined
  }
  // Read and Grep are refused for the key files only (keys-guard.ts); the rest of what they read uses the Read permission rules from denyRules.
  if (call.tool_name === 'Read' || call.tool_name === 'Grep') return keysReadDecision(call, cfg, real)
  if (call.tool_name !== 'Bash') return undefined
  const cmd = typeof input.command === 'string' ? input.command : undefined
  if (cmd === undefined) return { deny: 'Talos guard: cannot read this command, so it is blocked.' }
  const cwd = typeof call.cwd === 'string' ? call.cwd : undefined
  return pipIntoApp(cmd, cfg.home, process.env, cwd) ?? bashDecision(cmd, cfg, cwd)
}
