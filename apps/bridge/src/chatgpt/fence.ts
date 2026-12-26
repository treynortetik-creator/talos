// What ChatGPT's commands and file changes may reach, as a permission profile of Codex, which the Mac itself enforces (Seatbelt). It names
// what is allowed: the thread's folder, a temporary folder of its own, and what programs need to run at all (`:minimal`). The rest of the
// Mac is closed for reading and writing because it is not named, no command reaches the network, and `.env` files are closed in the
// thread's folder too. The places with keys, sign-ins and Talos's own data are named as closed, and a named place stays closed inside one
// that a yes opens. (Closing `:root` by name would keep everything closed after a yes.) A command gets the single places it asked for and
// never the whole Mac; `whyShut` says which it may ask for at all: no keys, nothing that holds them, and no writing to what runs later.
// The profile replaces Codex's older `sandbox` settings, which cannot close anything for reading; the two are never sent together.
//
// Nothing here is taken on trust: every start asks the running program to open files that must stay closed (`keysClosed`), and the
// conversation has to name this profile (driver.ts). If not, no message is sent.
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, sep } from 'node:path'
import { real } from '../guards/rules.ts'
import { LEAD_AUTOSTART_FILES, LEAD_AUTOSTART_FOLDERS } from '../lead/settings.ts'
import { guardedIn, placeClosed, under } from '../other-agents/closed.ts'

export const PROFILE = 'talos'

/**
 * Files with keys, wherever they lie: SIGN_IN_FILE in Codex's words. `[/]` is the slash before the name. Written as `/**` + `/.env*`, Codex would
 * also keep every folder of the Mac from being moved or deleted (its guard for patterns that name a folder, seatbelt.rs). These go by the
 * file's own name alone: they hold wherever its folder is moved, and for a file that is made later. The first one closes what lies in a
 * folder named like `.env`; its `[/]` keeps every other folder movable. `keysClosed` tries them at every start.
 */
const CLOSED_NAMES = [
  '.env*/**',
  ...['.env*', '*.env', '.netrc', '_netrc', '.npmrc', '.yarnrc.yml', '.pypirc', '.pgpass', '.my.cnf'],
  ...['.git-credentials', '.dockercfg', '.htpasswd', 'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*'],
  ...['*.pem', '*.p8', '*.p12', '*.pfx', '*.ppk'],
].map((n) => `/**[/]${n}`)

/** What runs by itself later, outside the lock: start files, launch agents, the job list, and the folders commands are found in. */
const laterPlaces = (home: string): string[] =>
  [
    ...[...LEAD_AUTOSTART_FILES, ...LEAD_AUTOSTART_FOLDERS].map((p) => p.replace(/^~/, home)),
    ...['/Library/LaunchAgents', '/Library/LaunchDaemons', '/private/var/at'],
  ].flatMap((p) => [p, real(p)])
/** The same by name, wherever it lies: git's folder with its hooks, start files, and what an agent or an editor runs from a folder it opens. */
const LATER_NAME =
  /^(?:\.git|\.gitconfig|\.husky|\.claude|\.mcp\.json|\.codex|\.agents|\.vscode|\.z(?:shrc|profile|shenv|login|logout)|\.bash(?:rc|_profile|_login|_logout)|\.profile|LaunchAgents|LaunchDaemons)$/i
/** Folders looked through at most, before a place is too big to open for writing. */
const MAX_LOOKED = 2000

/** A `.key` file that is no Keynote presentation (a folder or a zip) holds a key. */
function keyFile(path: string): boolean {
  if (!/\.key$/i.test(path)) return false
  let fd: number | undefined
  try {
    if (statSync(path).isDirectory()) return false
    fd = openSync(path, 'r')
    const start = Buffer.alloc(2)
    readSync(fd, start, 0, 2, 0)
    return start.toString() !== 'PK'
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT'
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** Does something in this folder run by itself later, or can that not be told? Links are not followed: the opening does not follow them. */
function holdsLater(folder: string): boolean {
  const left = [folder]
  for (let looked = 0; left.length > 0; looked++) {
    if (looked >= MAX_LOOKED) return true
    const at = left.pop() as string
    try {
      for (const e of readdirSync(at, { withFileTypes: true })) {
        if (LATER_NAME.test(e.name)) return true
        if (e.isDirectory()) left.push(join(at, e.name))
      }
    } catch (e) {
      if (!['ENOENT', 'ENOTDIR'].includes(String((e as NodeJS.ErrnoException).code))) return true // a file, or not there yet
    }
  }
  return false
}

/** Why a place is not opened, in words for the agent. */
export const SHUT = {
  path: 'Name each place as a full path.',
  keys: 'Files with keys and sign-ins stay closed, also with a yes. Do the work without them.',
  later: 'What runs by itself later (start files, launch agents, git’s own folder) is never changed by a command.',
  wide: 'This place is too big: it holds keys, or things that run by themselves later. Name the one file or folder you need.',
  own: 'You can use this place already: run the command without asking for it.',
} as const

type Places = { folder: string; own: readonly string[]; closed: readonly string[]; home: string }

/** Is the place, or a folder it lies in, one of what runs later? */
const runsLater = (path: string, home: string): boolean =>
  [path, real(path)].some(
    (p) => laterPlaces(home).some((l) => under(p, l)) || p.split(sep).some((n) => LATER_NAME.test(n)),
  )

/**
 * Why a yes may not open this place for one command; null: it may. Codex lets a narrower opening win over a closed place around it, so
 * nothing inside one is ever asked for; nor is a place that holds one, so that what the card says is true. Nor is a place its commands can
 * write already (`own`: the thread's folder, its temporary folder), except what is guarded there: a link put there after the yes would lead
 * the opening elsewhere.
 */
export function whyShut(path: string, how: 'read' | 'write', o: Places): string | null {
  if (!isAbsolute(path)) return SHUT.path
  const at = real(path)
  if (placeClosed(path, o.closed) || keyFile(at)) return SHUT.keys
  if (at === real(o.folder) || guardedIn(o.folder).some((g) => under(at, g) && under(path, g))) return null
  if ([o.folder, ...o.own].some((w) => [path, at].some((p) => under(p, w) || under(p, real(w))))) return SHUT.own
  const write = how === 'write'
  if (write && runsLater(path, o.home)) return SHUT.later
  const inside = [...o.closed, ...(write ? laterPlaces(o.home) : [])]
  return inside.some((c) => under(c, at)) || (write && holdsLater(at)) ? SHUT.wide : null
}

/** Why a file may not be changed at all; null: the owner is asked. In the thread's folder what is guarded is asked for, not closed. */
export function whyNotChanged(path: string, o: Places): string | null {
  if (placeClosed(path, o.closed) || keyFile(real(path))) return SHUT.keys
  return !under(real(path), real(o.folder)) && runsLater(path, o.home) ? SHUT.later : null
}

/** JSON's strings are TOML's too; a table is written inline. */
const toml = (v: unknown): string =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? `{${Object.entries(v)
        .map(([k, x]) => `${JSON.stringify(k)}=${toml(x)}`)
        .join(',')}}`
    : JSON.stringify(v)

/** The program's arguments: over every settings file, and paths only (an argument list can be read by others on this Mac). */
export function keysArgs(folder: string, closed: readonly string[]): string[] {
  const at = real(folder)
  const shut = (paths: readonly string[], how: 'deny' | 'read') => Object.fromEntries(paths.map((p) => [p, how]))
  const settings = {
    [`permissions.${PROFILE}`]: {
      filesystem: {
        ':minimal': 'read',
        ':workspace_roots': { '.': 'write' },
        ':tmpdir': 'write', // driver.ts gives one of its own
        ':slash_tmp': 'deny', // not named, Codex opens it
        ...shut(guardedIn(at), 'read'),
        ...shut([...closed, ...CLOSED_NAMES], 'deny'),
      },
      network: { enabled: false },
    },
    default_permissions: PROFILE,
    // Codex trusts a folder it may write, and then starts the programs that folder's own settings name, outside any sandbox. Never here.
    projects: { [at]: { trust_level: 'untrusted' }, [folder]: { trust_level: 'untrusted' } },
    project_root_markers: [],
    // The search is OpenAI's own: Codex asks OpenAI, no command does, so the closed network stays closed. `indexed` gives today's pages, but
    // OpenAI opens only addresses its index already has: one made up to carry something out of the folder is not among them. `live` opens
    // any address; `cached` opens none and can be old.
    web_search: 'indexed',
    cli_auth_credentials_store: 'file', // the sign-in stays in the closed folder, never in the person's keychain
    'features.hooks': false,
    'features.exec_permission_approvals': true, // a command can ask for single places, and a yes opens those alone
    'features.plugins': false,
    'agents.enabled': false, // a helper's asks would come from a conversation the thread does not know
    'features.goals': false, // no turn that nobody sent a message for
  }
  return Object.entries(settings).flatMap(([k, v]) => ['-c', `${k}=${toml(v)}`])
}

/** Are these the arguments (`keysArgs`) of a program kept out of this Talos home? The person's own Codex has none of them. */
export const keptOut =
  (talosHome: string) =>
  (args: string): boolean =>
    args.startsWith(`app-server -c permissions.${PROFILE}={`) && args.includes(`${JSON.stringify(talosHome)}="deny"`)

/** Says `open` when the folder and the one named first can be listed, then tries to read and to write each file and says `closed` for each no. */
const TRY =
  'ls . "$1" >/dev/null 2>&1 && echo open; shift; for f; do cat "$f" 2>/dev/null || echo closed; (: >> "$f") 2>/dev/null || echo closed; done'

/**
 * Does the running program keep its commands out? Tried with files of our own: one in the Talos home, one no rule names, and three that only
 * their names close (the third by its folder's), in the temporary folder its commands may use (`openDir`).
 */
export async function keysClosed(
  run: (command: { command: string[]; cwd: string; permissionProfile: string }) => Promise<unknown>,
  o: { folder: string; closedDir: string; openDir: string },
): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), 'talos-closed-'))
  const own = mkdtempSync(join(o.openDir, 'check-'))
  try {
    const named = ['.env.check', 'check.pem', '.envs/check'].map((n) => join(own, n))
    mkdirSync(join(own, '.envs'))
    const files = [join(dir, 'closed-check'), join(o.closedDir, 'closed-check'), ...named]
    for (const f of files) writeFileSync(f, 'read\n', { mode: 0o600 })
    const got = (await run({
      command: ['/bin/sh', '-c', TRY, 'sh', own, ...files],
      cwd: o.folder,
      permissionProfile: PROFILE,
    })) as { stdout?: unknown } | null
    return got?.stdout === `open\n${'closed\n'.repeat(2 * files.length)}`
  } finally {
    for (const d of [dir, own]) rmSync(d, { recursive: true, force: true })
  }
}
