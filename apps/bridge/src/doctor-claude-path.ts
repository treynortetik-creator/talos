// `talos-app doctor` and a `claude_path` in supervisor.json that no longer leads to a program (#2090): a version manager moved or
// removed the CLI Main was set up with, and Main then stayed stopped for days. This names the bad path, works out where the
// real `claude` is now, and `--fix-claude-path <path>` writes that one value (and nothing else).
//
// Finding the real program never runs the `claude` on PATH. A distro or account wrapper (`#!/bin/sh` ... `exec <real> "$@"`) is
// only READ, as text, a few hops deep; the one thing ever run is `<final program> --version`, with Main's launch environment.
import { execFile } from 'node:child_process'
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs'
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'
import { defaultIsExec } from './claude-path.ts'
import type { BridgeEnv } from './config.ts'
import type { Check } from './doctor-checks.ts'
import { writeFileAtomic } from './fsutil.ts'
import { resolveClaudeLaunch } from './readiness.ts'
import { realFileSync } from './real-file.ts'
import { isWsl } from './secrets/platform.ts'
import { type Approved, readApproved } from './supervisor/launch-approval.ts'
import { readSupervisorConfig } from './supervisor/main-config.ts'

export type Lookup = { PATH: string; HOME: string }

/** What the checks read from the machine, each replaceable in a test. */
export type ClaudePathSeams = {
  platform?: NodeJS.Platform
  /** Main's launch environment: what `--version` runs with (default: PATH and HOME of the lookup). */
  launchEnv?: NodeJS.ProcessEnv
  wsl?: boolean
  approved?: () => Approved
  /** The output of `<program> --version`, or null when it did not run (default: runs it, 20 s, killed at the limit). */
  version?: (program: string, env: NodeJS.ProcessEnv) => Promise<string | null>
  /** The owner uid that counts as root for a wrapper file and its folder (default 0; a test passes its own). */
  rootUid?: number
}

const MAX_HOPS = 6
const MAX_READ = 64 * 1024
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh'])
const EXEC_LITERAL = /^\s*exec\s+(?:-a\s+\S+\s+)?(["']?)(\/[^\s"'$`*?]+)\1\s+"\$@"\s*$/
const CLAUDE_VERSION = /\d+\.\d+\.\d+.*Claude Code/

/** Why `p` is not a program Main can start, or null when it is an executable regular file (links followed). */
export function pathProblem(p: string): string | null {
  let l: ReturnType<typeof lstatSync>
  try {
    l = lstatSync(p)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'is not there' : `cannot be read (${code})`
  }
  let st: ReturnType<typeof statSync>
  try {
    st = statSync(p)
  } catch (e) {
    return l.isSymbolicLink()
      ? 'is a link to something that is not there'
      : `cannot be read (${(e as NodeJS.ErrnoException).code})`
  }
  if (st.isDirectory()) return 'is a folder, not a program'
  if (!st.isFile()) return 'is not a regular file'
  try {
    accessSync(p, constants.X_OK)
  } catch {
    return 'is not executable'
  }
  return null
}

type Found = { path: string; chain: string[] }

/** What a program we only read must pass; `why` says what failed. `uid` is its owner, `head` its first 64 KB as text. */
function readProgram(real: string): { head: string; uid: number } | { why: string } {
  let fd: number
  try {
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (e) {
    return { why: `${real} cannot be opened (${(e as NodeJS.ErrnoException).code})` }
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) return { why: `${real} is not a regular file` }
    try {
      accessSync(real, constants.X_OK)
    } catch {
      return { why: `${real} is not executable` }
    }
    if (st.uid !== process.getuid?.() && st.uid !== 0) return { why: `${real} belongs to another user` }
    if ((st.mode & 0o022) !== 0) return { why: `${real} can be changed by someone else` }
    const buf = Buffer.alloc(Math.min(st.size, MAX_READ))
    const n = readSync(fd, buf, 0, buf.length, 0)
    return { head: buf.subarray(0, n).toString('latin1'), uid: st.uid }
  } finally {
    closeSync(fd)
  }
}

/** Whether the text is a script for sh, bash, dash or zsh. */
function shellScript(head: string): boolean {
  if (!head.startsWith('#!')) return false
  const words = (head.slice(2).split('\n', 1)[0] ?? '').trim().split(/\s+/)
  const first = basename(words[0] ?? '')
  const interpreter = first === 'env' ? basename(words.find((w, i) => i > 0 && !w.startsWith('-')) ?? '') : first
  return SHELLS.has(interpreter)
}

/** A wrapper that only sets variables before its one `exec`, as a packager's launcher does (the lines before the last). */
const EXPORT_LINE = /^export\s+[A-Za-z_][A-Za-z0-9_]*=(?:"[^"$`\\]*"|'[^']*'|[\w./:@+-]*)$/

/**
 * Every `claude` on the launch PATH in order, then the installer's own folder (as `type -aP` lists them, plus the one place the
 * launch also looks), each once.
 */
function candidates(lookup: Lookup): string[] {
  const all = [...lookup.PATH.split(delimiter).filter(Boolean), join(lookup.HOME, '.local', 'bin')].map((d) =>
    join(d, 'claude'),
  )
  return [...new Set(all)].filter((p) => defaultIsExec(p))
}

/**
 * Follows one `claude` through wrapper scripts, read as text, at most MAX_HOPS deep. Gives the program to suggest: the wrapper
 * that runs the real program when it is root-owned and only exports variables before its `exec` (a packager's launcher, which
 * keeps its variables and a path that survives updates), else the real program. Nothing owned by the owner's own account is
 * ever suggested as a wrapper. Runs nothing.
 */
function follow(first: string, seams: ClaudePathSeams): Found | { why: string } {
  const root = seams.rootUid ?? 0
  const chain: string[] = [first]
  const seen = new Set<string>()
  let launcher: string | null = null
  let cur = first
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    let real: string
    try {
      real = realFileSync(cur)
    } catch (e) {
      return { why: `${cur} cannot be followed (${(e as NodeJS.ErrnoException).code})` }
    }
    if (seen.has(real)) return { why: `${real} leads back to itself` }
    seen.add(real)
    const read = readProgram(real)
    if ('why' in read) return read
    if (!shellScript(read.head)) {
      // the launch approval's own rule: the path is its own real path
      if (realFileSync(real) !== real) return { why: `${real} is not its own real path` }
      return { path: launcher ?? real, chain }
    }
    const lines = read.head
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('#'))
    const last = lines.pop()
    const next = last ? EXEC_LITERAL.exec(last)?.[2] : undefined
    if (!next) return { why: `${real} is a script and Talos cannot tell what it runs; set claude_path by hand` }
    launcher = null
    if (read.uid === root && lines.every((l) => EXPORT_LINE.test(l))) {
      try {
        const dir = lstatSync(dirname(real))
        if (dir.isDirectory() && dir.uid === root && (dir.mode & 0o022) === 0 && realFileSync(real) === real)
          launcher = real
      } catch {}
    }
    chain.push(next)
    cur = next
  }
  return { why: `${first} goes through more than ${MAX_HOPS} wrapper scripts; set claude_path by hand` }
}

async function runVersion(program: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    const { stdout } = await promisify(execFile)(program, ['--version'], {
      env,
      timeout: 20_000,
      killSignal: 'SIGKILL',
      maxBuffer: 16_384,
    })
    return stdout
  } catch {
    return null
  }
}

/**
 * The suggestion: the first `claude` on the launch PATH (in order) that can be followed to a real program and answers
 * `--version` as Claude Code. One that cannot be followed is skipped and named in `skipped`, and the walk goes on. The only
 * thing ever run is `<suggestion> --version`, after its text was read and checked.
 */
export async function suggestClaudePath(
  lookup: Lookup,
  seams: ClaudePathSeams = {},
): Promise<{ path: string; chain: string[]; version: string; skipped: string[] } | { why: string }> {
  const env = seams.launchEnv ?? { PATH: lookup.PATH, HOME: lookup.HOME }
  const skipped: string[] = []
  for (const candidate of candidates(lookup)) {
    const found = follow(candidate, seams)
    if ('why' in found) {
      skipped.push(found.why)
      continue
    }
    const out = await (seams.version ?? runVersion)(found.path, env)
    const line = out?.trim().split('\n')[0] ?? ''
    if (CLAUDE_VERSION.test(line)) return { ...found, version: line, skipped }
    skipped.push(`${found.path} did not answer \`--version\` as Claude Code`)
  }
  return { why: skipped.length > 0 ? skipped.join('; ') : 'no `claude` was found on the launch PATH' }
}

/** What re-approving costs: on WSL the tray's approval; on plain Linux the root approval, when one exists. */
function approvalNote(seams: ClaudePathSeams): string | null {
  if (seams.wsl ?? isWsl())
    return 'This changes the approved launch: approve it again from the Talos tray, Approve this change.... Until then the supervisor will not answer Main’s start questions itself.'
  const approved = (seams.approved ?? (() => readApproved()))()
  if ('refused' in approved) return null
  return 'This changes the approved launch: approve it again as root. Until then the supervisor will not answer Main’s start questions itself.'
}

const VERSIONED = /\/v?\d+\.\d+\.\d+[^/]*(\/|$)/
const versionNote = (path: string) =>
  VERSIONED.test(path) ? 'This path names one version; an update that removes it stops Main again.' : null

/** The configured claude_path when it is an absolute path that is no program, with why; null otherwise (or on a Mac). */
function broken(env: BridgeEnv, seams: ClaudePathSeams): { path: string; why: string } | null {
  if ((seams.platform ?? process.platform) !== 'linux') return null
  const config = readSupervisorConfig(env.home, env.userHome, undefined, () => {})
  if ('error' in config || !isAbsolute(config.claudePath)) return null
  const why = pathProblem(config.claudePath)
  return why ? { path: config.claudePath, why } : null
}

/** The doctor row for a claude_path that is no longer a program; null when there is nothing wrong (or nothing to say). */
export async function claudePathCheck(
  env: BridgeEnv,
  lookup: Lookup,
  seams: ClaudePathSeams = {},
): Promise<Check | null> {
  const bad = broken(env, seams)
  if (!bad) return null
  const s = await suggestClaudePath(lookup, seams)
  const head = `supervisor.json names ${bad.path}, which ${bad.why}, so Main cannot start.`
  if ('why' in s)
    return {
      level: 'FAIL',
      name: 'Claude path',
      detail: `${head} No replacement was worked out: ${s.why}. Set claude_path in supervisor.json by hand.`,
    }
  const through =
    s.chain.length > 1 ? `found through ${s.chain.join(' -> ')}` : `found as ${s.chain[0]} on the launch PATH`
  const parts = [
    head,
    `Suggested: ${s.path} (${s.version}; ${through}).`,
    s.skipped.length > 0 ? `Skipped on the way: ${s.skipped.join('; ')}.` : null,
    `Fix it with: talos-app doctor --fix-claude-path ${s.path}`,
    approvalNote(seams),
    versionNote(s.path),
  ]
  return { level: 'FAIL', name: 'Claude path', detail: parts.filter(Boolean).join(' ') }
}

/**
 * `doctor --fix-claude-path <path>`: writes `claude_path` in supervisor.json, and nothing else, when `requested` is exactly the
 * suggestion worked out again now. Refuses (the file untouched) off Linux, for a supervisor.json that is a link or not a regular
 * file, a claude_path that still works, or any other path.
 */
export async function fixClaudePath(
  env: BridgeEnv,
  requested: string,
  raw: NodeJS.ProcessEnv,
  seams: ClaudePathSeams = {},
): Promise<{ ok: true; lines: string[] } | { ok: false; error: string }> {
  const no = (error: string) => ({ ok: false as const, error })
  if ((seams.platform ?? process.platform) !== 'linux') return no('--fix-claude-path works on Linux only')
  const file = join(env.home, 'supervisor.json')
  try {
    const l = lstatSync(file)
    if (l.isSymbolicLink() || !l.isFile()) return no(`${file} is a link or not a regular file; change it by hand`)
  } catch {
    return no(`${file} is not there`)
  }
  const bad = broken(env, seams)
  if (!bad) return no('claude_path in supervisor.json is not broken; nothing was changed')
  const launch = resolveClaudeLaunch(env, raw)
  const s = await suggestClaudePath(launch.lookup, { launchEnv: launch.launchEnv, ...seams })
  if ('why' in s) return no(`no replacement could be worked out (${s.why}); nothing was changed`)
  if (requested !== s.path) return no(`${requested} is not what doctor suggests now (${s.path}); nothing was changed`)
  const before = readFileSync(file)
  let doc: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(before.toString('utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    doc = parsed as Record<string, unknown>
  } catch {
    return no(`${file} is not a JSON object; nothing was changed`)
  }
  const was = typeof doc.claude_path === 'string' ? doc.claude_path : bad.path
  const next = { ...doc, claude_path: s.path }
  if (!readFileSync(file).equals(before))
    return no(`${file} changed while it was read; nothing was changed. Run it again`)
  writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`, statSync(file).mode & 0o7777, { durable: true })
  const after = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  const { claude_path: now, ...rest } = after
  const { claude_path: _old, ...others } = doc
  if (now !== s.path || !isDeepStrictEqual(rest, others))
    return no(`${file} does not read back as expected after the change; check it by hand`)
  return {
    ok: true,
    lines: [
      `claude_path is now ${s.path} (was ${was})`,
      ...[approvalNote(seams), versionNote(s.path)].filter((x): x is string => x !== null),
      'Main uses it at its next start: send Main a message or run `talos-app supervise start`',
    ],
  }
}
