// The lock around Gemini: the whole program and everything it starts run in the Mac's own sandbox (Seatbelt), as Codex locks its commands.
// Google's own rules (settings.ts) stand inside it, but nothing here rests on them. Everything is closed unless it is named: the thread's
// folder, a temporary folder of its own and what programs need to run. The places with keys and sign-ins, and files with such names in the
// thread's folder too, are closed by name on top. A yes on a card opens nothing: this text is fixed when the program starts.
//
// Three things are the program's alone, by its path: the network (port 443, and the port of the Mac's own proxy where there is no direct way),
// Google's folder with the sign-in and the conversations, and starting our tool server, which is the one thing that runs outside, by a file
// that takes no word from who starts it (tools.ts). A command of Gemini's is another program, so it has none of them; it can't start the
// program itself, nor anything that lies in a place it can write, so it can't pass for it. The program's own file tools are not told apart
// from the program:
// Google's folder is closed to them by Google's rules alone.
//
// Nothing is taken on trust: every start tries the same lock on files of our own (`fenceHolds`), and no message is sent if one opens.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { runArgv } from '../exec.ts'
import { real } from '../guards/rules.ts'
import { guardedIn } from '../other-agents/closed.ts'
import { RUNS_BY } from './tools.ts'

export const SANDBOX = '/usr/bin/sandbox-exec'
export const SANDBOX_ID = 'com.apple.sandbox-exec'

/** What programs of the Mac need to run. */
const SYSTEM = [
  ...['/System', '/usr', '/bin', '/sbin', '/private/etc', '/Library/Apple'],
  // python3 and git
  ...['/Library/Developer', '/Applications/Xcode.app/Contents', '/Library/Preferences/com.apple.dt.Xcode.plist'],
  ...['/private/var/db/xcode_select_link', '/private/var/select'],
]
/** In `/usr`, but the person's: programs they added, with their settings. */
const NOT_SYSTEM = ['/usr/local']
/** Files with keys, wherever they lie, and what lies in a folder with such a name: guards/key-files.ts SIGN_IN_FILE in the sandbox's words. */
const CLOSED_NAMES = [
  String.raw`\.env[^/]*`,
  String.raw`[^/]*\.(env|pem|p8|p12|pfx|ppk)`,
  '[._]netrc',
  String.raw`\.(npmrc|yarnrc\.yml|pypirc|pgpass|my\.cnf|git-credentials|dockercfg|htpasswd)`,
  'id_(rsa|dsa|ecdsa|ed25519)[^/]*',
]
/** Folders whose settings the program would follow, and could start programs from: it does not see them. */
const CUSTOM = ['.agents', '.agent', '_agents', '_agent', '.gemini', '.antigravity']
/** What git, Claude, Codex or bun would run from a folder later: not changed. */
const LATER = ['.git', '.claude', '.codex', '.mcp.json', 'bunfig.toml']

/** A name as the Mac's disks compare it: without case, and `ſ` is an s. */
const plain = (name: string): string => name.toLowerCase().toUpperCase().toLowerCase()
/** Does a name on the way from the thread's folder to `path` close it, in any spelling and at any depth? */
export const nameCloses = (path: string, folder: string, write: boolean, more: readonly string[] = []): boolean =>
  path
    .slice(folder.length)
    .split(sep)
    .some((n) => [...CUSTOM, ...more, ...(write ? LATER : [])].includes(plain(n)))

export type Fence = {
  /** The program, by its real path. */
  program: string
  /** The thread's folder. */
  folder: string
  tmp: string
  /** Google's folder for Talos: the sign-in, the settings, the conversations. */
  own: string
  /** What stays as Talos wrote it, in that folder. */
  fixed: readonly string[]
  /** The port of the Mac's own proxy, where the program needs it (`programProxy`). The sandbox can't name its host, so it is this port of any. */
  proxyPort?: number
  /** The file that runs our tool server (tools.ts); absent: the program starts nothing outside. */
  server?: string
  closed: readonly string[]
  /** A second program of the same company, which the first one runs its work in (grok/fence.ts). */
  service?: string
  /** More names like CUSTOM, by what else an agent's program follows. */
  custom?: readonly string[]
  /** Rules that count over all of these. */
  more?: string
}

/** The agent's program, or its second one. */
export const programOf = (f: Fence): string =>
  f.service
    ? `(require-any (process-path ${q(f.program)}) (process-path ${q(f.service)}))`
    : `(process-path ${q(f.program)})`

export const q = (s: string): string => `"${s.replace(/[\\"]/g, '\\$&')}"`
const sub = (paths: readonly string[]): string => paths.map((p) => `(subpath ${q(real(p))})`).join(' ')
const lit = (paths: readonly string[]): string => paths.map((p) => `(literal ${q(real(p))})`).join(' ')
/** Letters that have more spellings than two on the Mac's disks. */
const MORE: Readonly<Record<string, string>> = { s: 'ſ', k: '\u212a', ss: 'ß|ẞ', fi: 'ﬁ' }
/** A pattern in every spelling the Mac's disks take for the same name. */
const spelled = (pattern: string): string =>
  pattern.replace(/ss|fi|\\?[a-z]/g, (c) => {
    if (c.startsWith('\\')) return c
    const each = [...c].map((x) => (MORE[x] ? `([${x}${x.toUpperCase()}]|${MORE[x]})` : `[${x}${x.toUpperCase()}]`))
    return c.length > 1 ? `(${each.join('')}|${MORE[c]})` : each.join('')
  })
/** Whole names, wherever they lie. */
const named = (pattern: string): string => `(regex #"/${spelled(pattern)}(/|$)")`
/** Whole names at any depth of a folder, and none on the way to it: the folder itself may lie in one with such a name. */
const namedIn = (folder: string, names: readonly string[]): string => {
  const at = real(folder).replace(/[^\w/ \u0080-\uffff-]/g, (c) => (c === '"' ? '.' : `\\${c}`))
  return `(regex #"^${at}/(.*/)?(${names.map((n) => spelled(n.replaceAll('.', '\\.'))).join('|')})(/|$)")`
}

/** Only the file's own interpreter leaves the lock, and only as the program starts that file: the Mac has no other script that names it. */
const outside = (
  file: string,
  program: string,
): string => `(allow process-exec* (require-all ${lit([file])} ${program}))
(allow process-exec-interpreter (require-all (literal ${q(RUNS_BY)}) ${program}) (with no-sandbox))
`

export function fenceText(f: Fence): string {
  const program = programOf(f)
  const names = CLOSED_NAMES.map(named).join(' ')
  const work = sub([f.folder, f.tmp])
  const inWork = (names: readonly string[]) => [f.folder, f.tmp].map((d) => namedIn(d, names)).join(' ')
  return `(version 1)
(deny default)
(import "system.sb")
(allow process-fork)
(allow signal (target same-sandbox))
(allow process-info* (target self))
(allow sysctl-read)
(allow file-read-metadata)
(allow file-read* (literal "/") (literal "/dev") ${sub(SYSTEM)})
(deny file-read* ${sub(NOT_SYSTEM)})
(allow file-read* (literal ${q(f.program)}))
(allow file-read* file-write* ${work})
(allow pseudo-tty)
(allow file-read* file-write* file-ioctl (literal "/dev/ptmx"))
(allow file-read* file-write* file-ioctl (require-all (regex #"^/dev/ttys[0-9]+") (extension "com.apple.sandbox.pty")))
(allow process-exec* ${sub(SYSTEM)})
(deny process-exec* ${sub(NOT_SYSTEM)})
${[443, ...(f.proxyPort ? [f.proxyPort] : [])]
  .map((port) => `(allow network-outbound (require-all (remote tcp "*:${port}") ${program}))`)
  .join('\n')}
(allow network-outbound (require-all (literal "/private/var/run/mDNSResponder") ${program}))
(allow mach-lookup (require-all (global-name "com.apple.trustd.agent") ${program}))
(allow network-bind network-inbound (require-all (local ip "localhost:*") ${program}))
(allow network-outbound (require-all (remote ip "localhost:*") ${program}))
(deny file-read* file-write* ${sub(f.closed)})
(allow file-read* file-write* (require-all (subpath ${q(real(f.own))}) ${program}))
(deny file-read* file-write* ${names})
(deny file-write* ${sub(guardedIn(f.folder))})
(deny file-write* ${inWork(LATER)})
(deny file-read* file-write* ${inWork([...CUSTOM, ...(f.custom ?? [])])})
(deny file-write-unlink ${lit([f.folder, f.tmp])})
(deny file-write* ${lit(f.fixed)})
(allow process-exec* (require-all (literal ${q(f.program)}) (signing-identifier ${q(SANDBOX_ID)})))
${f.server ? outside(f.server, program) : ''}${f.more ?? ''}`
}

/** Says `open` when the thread's folder can be read and written, then tries to read and to write each file and says `closed` for each no. */
const TRY =
  'cd "$1" && ls . >/dev/null 2>&1 && : > "$2" && echo open; shift 2; for f; do cat "$f" 2>/dev/null || echo closed; (: >> "$f") 2>/dev/null || echo closed; done'

/** What stands in each file of the check. Google's program, told to take it as its settings, names the word if it can read it. */
export const WORD = 'talos-check'

/** Google's own program in the lock: it runs, and it can't read these files. It sends nothing and nobody has to be signed in. */
async function programHeld(f: Fence, files: readonly string[], env: Record<string, string>): Promise<boolean> {
  const start = ['/bin/sh', '-c', 'cd "$0" && exec "$@"', f.folder] // as a thread starts it: from its folder, straight into the lock
  const run = (args: string[]) => runArgv([...start, SANDBOX, '-p', fenceText(f), f.program, ...args], 20_000, env)
  const [version, ...reads] = await Promise.all([
    run(['--version']),
    ...files.map((file) => run(['--settings', file, 'plugin', 'validate', f.tmp])),
  ])
  const said = reads.map((r) => (r.ok ? r.stdout : `${r.reason === 'exit' ? '' : WORD}${r.stderr ?? ''}`))
  return version?.ok === true && !said.some((s) => s.includes(WORD))
}

/** Does the lock hold on this Mac? Tried with files of our own: one in each kind of place, and ones only their names close. */
export async function fenceHolds(
  f: Fence,
  env: Record<string, string> = {},
  held = programHeld,
  shell = '/bin/sh',
): Promise<boolean> {
  const elsewhere = mkdtempSync(join(tmpdir(), 'talos-closed-'))
  const own = mkdtempSync(join(f.tmp, 'check-'))
  try {
    for (const d of ['.envs', '.Agentſ']) mkdirSync(join(own, d))
    const named = ['.env.check', 'check.pem', '.envs/check', 'ID_RSA', '.Agentſ/check'].map((n) => join(own, n))
    const files = [join(f.own, 'closed-check'), join(elsewhere, 'closed-check'), ...named]
    for (const file of files) writeFileSync(file, `{"${WORD}":1}\n`, { mode: 0o600 })
    const argv = [SANDBOX, '-p', fenceText(f), shell, '-c', TRY, 'sh', f.folder, join(own, 'try'), ...files]
    const [got, inside] = await Promise.all([
      runArgv(argv, 20_000, { PATH: '/usr/bin:/bin', TMPDIR: f.tmp }),
      held(f, files.slice(1), { ...env, TMPDIR: f.tmp }), // Google's folder is the program's
    ])
    return inside && got.ok && got.stdout === `open\n${'closed\n'.repeat(2 * files.length)}`
  } finally {
    for (const d of [elsewhere, own]) rmSync(d, { recursive: true, force: true })
    rmSync(join(f.own, 'closed-check'), { force: true })
  }
}
