// The MCP servers a locked session may run (the OS sandbox, guards/os-sandbox.ts). Claude Code starts MCP servers OUTSIDE the
// sandbox, so with the lock on Talos writes each session's MCP file itself (os-sandbox-mcp.ts) and a server goes in only after the
// checks here. A server that fails is left out and named, never started (a warning, not a refusal). Pure: nothing here writes.
//
// What the checks guard against: a server's command, arguments and environment are what runs unsandboxed, so none of them may point
// at a file a session can write (its own folder, the shared temp folders), load code from one, or steer the program through its
// environment (NODE_OPTIONS, PATH, LD_PRELOAD and the like). Each stdio server is run through Talos's launcher (launcherText): a
// fixed file that moves to an empty folder and starts the real program, with no shell, because Claude Code ignores a server's `cwd`.
//
// A reason (`why`) names a part of the entry in words ("its command", "an argument") and never holds a value from it.
import { accessSync, constants, statSync } from 'node:fs'
import { basename, delimiter, isAbsolute, join } from 'node:path'
import { CACHE_ENV } from '../lead/settings.ts'
import { realFileSync } from '../real-file.ts'
import { quoteWord } from './command-line.ts'
import { foldName, inWritable, realOf, under } from './os-sandbox-folder.ts'
import { downloadProblem } from './os-sandbox-mcp-download.ts'
import {
  hasNonAscii,
  lc,
  namesFolder,
  PLAIN_HTTPS_URL,
  PYTHON,
  pathStretches,
  RUNNERS,
  runnerLineOption,
  SHELL_META,
  SHELLS,
  startsFromArguments,
  startsProgram,
  tooManyPaths,
  WRAPPERS,
} from './os-sandbox-mcp-names.ts'

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v)

/** How the locked MCP file's text is written, in the words the shared parity golden has (names.mcpJson): the one canonical form both apps write. */
export const MCP_JSON_FORMAT =
  'sorted keys (UTF-16 code unit order, so "10" comes before "9"), 2-space indent, trailing newline, strings escaped as JSON.stringify does (a "/" and non-ASCII are written as they are)'

const NL = '\n'
const byUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/** The locked MCP file's text: keys in sorted order at every level (never the engine's numeric-first order), 2-space indent, a trailing newline. */
export function canonicalJson(v: unknown): string {
  const at = (x: unknown, ind: string): string => {
    const inner = `${ind}  `
    if (Array.isArray(x))
      return x.length === 0
        ? '[]'
        : `[${NL}${x.map((e) => `${inner}${at(e ?? null, inner)}`).join(`,${NL}`)}${NL}${ind}]`
    if (x !== null && typeof x === 'object') {
      const keys = Object.keys(x)
        .filter((k) => (x as Json)[k] !== undefined)
        .sort(byUnits)
      if (keys.length === 0) return '{}'
      const lines = keys.map((k) => `${inner}${JSON.stringify(k)}: ${at((x as Json)[k], inner)}`)
      return `{${NL}${lines.join(`,${NL}`)}${NL}${ind}}`
    }
    return JSON.stringify(x)
  }
  return `${at(v, '')}${NL}`
}

/**
 * The folder every locked stdio server starts in: `/`. Claude Code ignores a server's `cwd`, and a shared working folder would let one server
 * plant code (a `python -m` import) for another; `/` is root-owned and nobody here can write it.
 */
export const MCP_CWD = '/'

/** The launcher every locked stdio server starts through: `<launcher> <folder> -- <program> <args...>`. No shell reads the program or its arguments. */
export const launcherText = (): string =>
  [
    '#!/bin/sh',
    "# Talos's MCP launcher (the extra lock): moves to the folder it is given (`/`) and starts the program after `--`.",
    '# The program and its arguments are never read by a shell. TMPDIR is the private folder beside this file, and DEVELOPER_DIR and SDKROOT are unset.',
    'unset DEVELOPER_DIR SDKROOT',
    // no program looked up on PATH: a headersHelper inherits it as it is
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's own expansion
    'TMPDIR=${0%/*}/mcp-tmp',
    'export TMPDIR',
    'dir=$1',
    '[ "$2" = "--" ] || exit 2',
    'shift 2',
    'cd -- "$dir" || exit 126',
    'exec "$@"',
    '',
  ].join('\n')

// ---- ${VAR} -------------------------------------------------------------------------------------------------------------------

/** A name from the owner's own file (an env key, a `${VAR}`) as it may appear in a line the owner is told: only a plain identifier, else `fallback`. The text is the owner's, so it may be a token, a path or a line break. */
export const safeName = (s: string, fallback: string): string =>
  /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(s) ? s : fallback

const VAR = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g

/**
 * Claude Code's `${VAR}` and `${VAR:-default}`, filled in from the login environment (it does the same for a --mcp-config file, so
 * the value is the one it would have used). A `$` left afterwards, or a name that is not set and has no default, is a `why`.
 */
export function expandVars(
  text: string,
  env: Readonly<Record<string, string | undefined>>,
): { value: string } | { why: string } {
  let missing: string | null = null
  let nested: string | null = null
  const value = text.replace(VAR, (_m, name: string, dflt: string | undefined) => {
    if (dflt?.includes('$')) {
      nested ??= name
      return ''
    }
    const v = env[name]
    if (v !== undefined) return v
    if (dflt !== undefined) return dflt
    missing ??= name
    return ''
  })
  if (nested !== null) return { why: `its default for ${safeName(nested, 'a variable')} holds a "$"` }
  if (missing !== null) return { why: `it names ${safeName(missing, 'a variable')}, which is not set` }
  if (value.includes('$')) return { why: 'it holds a "$" that Talos cannot fill in' }
  return { value }
}

// ---- the owner's caches -------------------------------------------------------------------------------------------------------

/** The cache variables a runner (npx, uvx, ...) reads: the sandbox's own list, and the ones a locked server would otherwise lose. */
export const OWNER_CACHE_KEYS: readonly string[] = [
  ...Object.keys(CACHE_ENV),
  'UV_CACHE_DIR',
  'UV_TOOL_DIR',
  'DENO_DIR',
  'PIPX_HOME',
]

const defaults = (home: string, mac: boolean): Record<string, string> => ({
  npm_config_cache: join(home, '.npm'),
  npm_config_store_dir: mac ? join(home, 'Library', 'pnpm', 'store') : join(home, '.local', 'share', 'pnpm', 'store'),
  BUN_INSTALL_CACHE_DIR: join(home, '.bun', 'install', 'cache'),
  XDG_CACHE_HOME: join(home, '.cache'),
  XDG_STATE_HOME: join(home, '.local', 'state'),
  PNPM_HOME: mac ? join(home, 'Library', 'pnpm') : join(home, '.local', 'share', 'pnpm'),
  npm_config_devdir: mac ? join(home, 'Library', 'Caches', 'node-gyp') : join(home, '.cache', 'node-gyp'),
  PLAYWRIGHT_BROWSERS_PATH: mac
    ? join(home, 'Library', 'Caches', 'ms-playwright')
    : join(home, '.cache', 'ms-playwright'),
  UV_CACHE_DIR: mac ? join(home, 'Library', 'Caches', 'uv') : join(home, '.cache', 'uv'),
  UV_TOOL_DIR: join(home, '.local', 'share', 'uv', 'tools'),
  DENO_DIR: mac ? join(home, 'Library', 'Caches', 'deno') : join(home, '.cache', 'deno'),
  PIPX_HOME: mac ? join(home, 'Library', 'Application Support', 'pipx') : join(home, '.local', 'share', 'pipx'),
})

const outside = (p: string, writable: readonly string[], platform?: NodeJS.Platform): boolean =>
  !inWritable(p, writable, platform)

/** The PATH entries of `env` that are absolute and where a session cannot write (a program found there cannot be one a session made). */
export function cleanPath(
  env: Readonly<Record<string, string | undefined>>,
  writable: readonly string[],
  platform?: NodeJS.Platform,
): string[] {
  const out: string[] = []
  for (const d of (env.PATH ?? '').split(delimiter))
    if (d && isAbsolute(d) && outside(d, writable, platform) && !out.includes(d)) out.push(d)
  return out
}

/**
 * What a locked stdio server's environment says about caches and PATH: each cache variable is the login environment's own when it is
 * an absolute path where a session cannot write, else the platform's default under the owner's home (~/.npm, ~/.cache, ...); and a
 * PATH of the clean entries only; and TMPDIR, when given, as it is (Talos's own folder, on every platform: the Mac's /usr/bin shims keep
 * their choice of developer tools under $TMPDIR). DEVELOPER_DIR and SDKROOT are never in it. `why` when a default, or `tmp`, lands where a
 * session can write (the session folder is the home): no runner can then use the owner's caches.
 */
export function ownerCacheEnv(
  base: Readonly<Record<string, string | undefined>>,
  userHome: string,
  platform: NodeJS.Platform,
  writable: readonly string[],
  tmp?: string,
): { env: Record<string, string> } | { why: string } {
  const dflt = defaults(userHome, platform === 'darwin')
  const env: Record<string, string> = {}
  for (const k of OWNER_CACHE_KEYS) {
    const v = base[k]
    const d = dflt[k] as string
    if (v && isAbsolute(v) && outside(v, writable, platform)) env[k] = v
    else if (outside(d, writable, platform)) env[k] = d
    else return { why: 'the owner’s package caches are inside a folder a session can write' }
  }
  const dirs = cleanPath(base, writable, platform)
  env.PATH = (dirs.length > 0 ? dirs : ['/usr/bin', '/bin']).join(delimiter)
  if (tmp !== undefined) {
    if (!outside(tmp, writable, platform))
      return { why: 'Talos’s MCP temp folder is inside a folder a session can write' }
    env.TMPDIR = tmp
  }
  return { env }
}

// ---- one entry ----------------------------------------------------------------------------------------------------------------

export type HardenCtx = {
  /** The folders a session can write, by real path (its own, and the shared temp folders). */
  writable: readonly string[]
  /** The login environment: where `${VAR}` and PATH come from. */
  env: Readonly<Record<string, string | undefined>>
  /** The owner's home folder (a `~/` argument is read against it). */
  userHome: string
  /** Talos's launcher file and the empty folder it moves to. */
  launcher: string
  mcpCwd: string
  /** ownerCacheEnv's answer. */
  caches: { env: Record<string, string> } | { why: string }
  /** The system whose disk the names are compared on (default: this one); a test passes 'darwin'. */
  platform?: NodeJS.Platform
}

/** Flags that load a file or code the program was not named with. */
const LOADERS =
  /^(?:-r|--require|--import|--loader|--experimental-loader|--env-file|--env-file-if-exists|--preload)(?:=|$)/
/** Environment a server entry may carry: names of this shape, and no loader family. */
const ENV_SHAPE =
  /^(?:[A-Z][A-Z0-9_]*_(?:TOKEN|API_KEY|KEY|SECRET|PAT|PASSWORD|URL|HOST|PORT|REGION|ORG|PROJECT|WORKSPACE|ID)|DEBUG|LOG_LEVEL|CLAUDE_PLUGIN_ROOT)$/
/** Variables the lock sets itself or leaves unset: an entry's own are dropped, never copied (the Mac's /usr/bin shims run what these name). */
const ENV_DROPPED = new Set(['DEVELOPER_DIR', 'SDKROOT'])
const ENV_FAMILIES =
  /^(?:NODE_|PYTHON|LD_|DYLD_|BASH_ENV$|ENV$|PATH$|HOME$|XDG_|npm_config_|UV_|PIP_|BUN_|DENO_|GIT_|PERL5LIB$|RUBY|JAVA_TOOL_OPTIONS$)/i

/** Programs that run a program given in their own arguments (`python -c`, `node -e`, `perl -e`, ...): the code is as good as a file the entry names, and is not checked. */
const INLINE_CODE: Array<[RegExp, RegExp]> = [
  [/^(?:node|nodejs|bun)$/, /^(?:-[A-Za-z]*[ep][A-Za-z]*|--eval(?:=.*)?|--print(?:=.*)?)$/],
  [PYTHON, /^-[A-Za-z]*c[A-Za-z]*$/],
  [/^java$/, /^--source(?:=.*)?$/],
  [/^(?:perl|ruby|lua)$/, /^-[A-Za-z]*[eE][A-Za-z]*$/],
  [/^php$/, /^-[A-Za-z]*r[A-Za-z]*$/],
]
const AWKS = /^(?:awk|gawk|mawk|nawk)$/

/** Python's short flags that take a value (the rest of the argument, else the next one): `-c`, `-W`, `-X`, `-Q`. */
const PY_VALUE_FLAGS = new Set(['c', 'W', 'X', 'Q'])

/**
 * The module a python command line runs (`-m`), found the way python parses its options: each argument that starts with a single `-` is a cluster of
 * letters; at an `m` the module is the rest of that argument, else the next argument; a flag that takes a value takes the rest of its argument (else the
 * next one), so that value is not mistaken for a module. The first word that is not an option (a script, `-`, `--`) ends the options. null: none.
 */
export function pythonModule(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string
    if (!a.startsWith('-') || a === '-' || a === '--') return null
    if (a.startsWith('--')) continue
    for (let k = 1; k < a.length; k++) {
      const letter = a[k] as string
      if (letter === 'm') return a.length > k + 1 ? a.slice(k + 1) : (args[i + 1] ?? '')
      if (PY_VALUE_FLAGS.has(letter)) {
        if (a.length === k + 1) i++ // its value is the next argument
        break
      }
    }
  }
  return null
}

/** The reason a program given with these arguments runs code written into the entry, or null. */
function inlineProblem(names: readonly string[], args: readonly string[]): string | null {
  if (names.some((n) => AWKS.test(n))) return 'its command is awk, which runs a program written in its arguments'
  if (names.some((n) => n === 'deno') && args[0] === 'eval')
    return 'its arguments run code written into them (deno eval)'
  for (const [who, flag] of INLINE_CODE)
    if (names.some((n) => who.test(n)) && args.some((a) => flag.test(a)))
      return 'its arguments run code written into them (an inline-code flag)'
  return null
}

const strOf = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/** `program` as an absolute real path: a bare name found on the clean PATH, a path as it is when absolute. null when none is found. */
function resolveProgram(program: string, ctx: HardenCtx): { real: string; written: string } | null {
  const dirs = program.includes('/') ? [''] : cleanPath(ctx.env, ctx.writable, ctx.platform)
  if (program.includes('/') && !isAbsolute(program)) return null
  for (const d of dirs) {
    const p = d === '' ? program : join(d, program)
    try {
      const st = statSync(p)
      if (!st.isFile()) continue
      accessSync(p, constants.X_OK)
      return { real: realFileSync(p), written: p }
    } catch {}
  }
  return null
}

/** A word that names a script file: by a relative path it is whatever the folder holds, so it is refused (an absolute one is judged by where it is). */
const SCRIPT_FILE = /\.(?:py|sh|js|mjs|cjs|ts|mts|rb|pl|php|lua)$/

const URL_WORD = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//

/**
 * The path a word names, read as the path rule reads it: the word itself, or the value of a flag (`--flag=value`, or a short flag with its value
 * attached, `-C..`), with `~` filled in. A web address (`https://host/path`) names none, so null; so does a bare flag. A `file:` address is the
 * path it holds. A word that only has `://` somewhere inside it (`/tmp/x://y`) is a path like any other.
 */
export function wordPath(a: string, userHome: string): string | null {
  let path = a
  if (a.startsWith('-')) {
    const eq = a.indexOf('=')
    if (eq >= 0) path = a.slice(eq + 1)
    else if (/^-[A-Za-z]./.test(a)) path = a.slice(2)
    else return null
  }
  if (URL_WORD.test(path)) {
    if (!/^file:/i.test(path)) return null
    path = path.slice('file://'.length)
    if (!path.startsWith('/')) path = path.includes('/') ? path.slice(path.indexOf('/')) : '/'
  }
  if (path === '~' || path.startsWith('~/')) path = join(userHome, path.slice(1))
  return path
}

/** The reason an argument cannot be allowed, or null: a path where a session can write, a `.` or `..` segment, a flag that loads code. */
function argProblem(a: string, python: boolean, ctx: HardenCtx): string | null {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are what is looked for
  if (/[\x00-\x1f\x7f]/.test(a)) return 'an argument has a control character'
  // a `file://` address that names a host is read only where the word, or a flag's value, starts
  const value = !/^-(?:[A-Za-z]|.*=)/.test(a) ? 0 : a.includes('=') ? a.indexOf('=') + 1 : 2
  if ([...a.matchAll(/(?<![A-Za-z])file:\/\/(?=[^/])/gi)].some((m) => m.index !== 0 && m.index !== value))
    return 'an argument holds a file: address that cannot be checked'
  if (LOADERS.test(a)) return `an argument (${a.split('=')[0]}) loads a file or code`
  // a `%` stands for another character there, so the folder it names cannot be read
  if (a.includes('%') && /(^|[^A-Za-z])file:/i.test(a)) return 'an argument is a file: address with a % in it'
  if (python && /^-X/.test(a)) return 'an argument (-X) changes how python runs'
  if (a.includes('/') && a.split('/').some((x) => x === '.' || x === '..'))
    return 'an argument is a path with a . or .. part'
  const path = wordPath(a, ctx.userHome)
  if (path === null) return null
  if (path === '.' || path === '..') return 'an argument is . or .., which is the folder it starts in'
  if (!a.startsWith('-') && !isAbsolute(a) && SCRIPT_FILE.test(a)) return 'an argument is a script by a relative path'
  if (!path.includes('/')) return null
  if (path.split('/').some((s) => s === '.' || s === '..')) return 'an argument is a path with a . or .. part'
  // a relative path resolves from "/" (where the launcher starts the program): judged as "/" + path
  if (!isAbsolute(path) && !outside(`/${path}`, ctx.writable, ctx.platform))
    return 'an argument is a path where a session can write'
  if (isAbsolute(path) && !outside(path, ctx.writable, ctx.platform))
    return 'an argument is a path where a session can write'
  return null
}

/**
 * The reason a stretch of a word (between spaces, `=`, `:`, `,` and the characters a shell reads: pathStretches) cannot be allowed, or null: an absolute path, or one under `~`, where a
 * session can write; a relative one that holds a `/` is judged as "/" + piece (the program starts from "/"), the way argProblem judges a whole relative word.
 */
function pieceProblem(word: string, ctx: HardenCtx): string | null {
  const stretches = pathStretches(word)
  if (stretches === null) return 'an argument holds more paths than can be checked'
  for (const p of stretches) {
    const path = p === '~' || p.startsWith('~/') ? join(ctx.userHome, p.slice(1)) : p
    if (isAbsolute(path) && !outside(path, ctx.writable, ctx.platform))
      return 'an argument is a path where a session can write'
    if (!isAbsolute(path) && path.includes('/')) {
      if (path.split('/').some((s) => s === '.' || s === '..')) return 'an argument is a path with a . or .. part'
      if (!outside(`/${path}`, ctx.writable, ctx.platform)) return 'an argument is a path where a session can write'
    }
  }
  // a folder whose own path holds such a character is also looked for by itself (also as written without the Mac's `/private`)
  const text = foldName(word, ctx.platform)
  const named = (d: string) => namesFolder(text, foldName(d, ctx.platform))
  if (ctx.writable.some((d) => named(d) || named(d.replace(/^\/private\//, '/'))))
    return 'an argument is a path where a session can write'
  return null
}

/** One stdio server (its `$` already filled in). */
function stdio(def: Json, ctx: HardenCtx): { def: Json } | { why: string } {
  if ('cwd' in def) return { why: 'it sets its own cwd' }
  const command = strOf(def.command)
  if (!command) return { why: 'it has no command' }
  const args = def.args === undefined ? [] : Array.isArray(def.args) ? def.args : null
  if (!args || !args.every((a) => typeof a === 'string')) return { why: 'its arguments are not a list of words' }
  // the disk folds some characters onto ASCII letters (a long s is an s), so a name is read only when it is plain ASCII
  if (hasNonAscii(command)) return { why: 'its command has a character outside plain ASCII' }
  if ((args as string[]).some(hasNonAscii)) return { why: 'an argument has a character outside plain ASCII' }
  // a quote, a backslash, `;`, `<` and the like hide a name from the piece rules (`'sh'` is sh to a shell), so an argument holding one is not read at all;
  // a whole plain https address is read anyway, because none of its characters hides a name
  if ((args as string[]).some((a) => SHELL_META.test(a) && !PLAIN_HTTPS_URL.test(a)))
    return { why: 'an argument has a character a shell reads' }
  if (tooManyPaths(args as string[])) return { why: 'its arguments hold more paths than can be checked' }
  const found = resolveProgram(command, ctx)
  if (!found) return { why: 'its command is not an absolute path or a program on a safe PATH' }
  const { real, written } = found
  if (
    !outside(real, ctx.writable, ctx.platform) ||
    ctx.writable.some((d) => under(foldName(written, ctx.platform), foldName(d, ctx.platform)))
  )
    return { why: 'its command is a file a session can write' }
  const names = [lc(basename(command)), lc(basename(real))]
  if (names.some((n) => SHELLS.has(n)) && (args as string[]).some((a) => /^-[A-Za-z]*c/.test(a)))
    return { why: 'its command is a shell run on a line of text' }
  const runner = names.some((n) => RUNNERS.test(n))
  // the word `exec` is a runner's own subcommand for npm and pnpm only (bun exec and yarn exec run what follows)
  if (
    names.some((n) => WRAPPERS.has(n)) ||
    startsFromArguments(
      args as string[],
      names.some((n) => n === 'npm' || n === 'pnpm'),
    )
  )
    return { why: 'its command starts another program from its arguments' }
  if (runner && (args as string[]).some(runnerLineOption))
    return { why: 'its command is a runner given an option that runs a command line' }
  const python = names.some((n) => PYTHON.test(n))
  const inline = inlineProblem(names, args as string[])
  if (inline) return { why: inline }
  const download = downloadProblem(names, args as string[])
  if (download) return { why: download }
  for (const a of args as string[]) {
    const bad = argProblem(a, python, ctx) ?? pieceProblem(a, ctx)
    if (bad) return { why: bad }
  }
  // `python -m tmp.x` resolves from "/": a top-level folder that holds a folder a session can write is theirs
  const module = python ? pythonModule(args as string[]) : null
  if (module !== null && ctx.writable.some((w) => under(realOf(w), `/${module.split('.')[0]}`)))
    return { why: 'its -m module starts with a top-level folder that holds a folder a session can write' }
  const env = def.env === undefined ? {} : isObject(def.env) ? def.env : null
  if (!env) return { why: 'its env is not a table' }
  for (const [k, v] of Object.entries(env)) {
    if (ENV_DROPPED.has(k)) continue
    const label = safeName(k, 'an env name')
    if (typeof v !== 'string') return { why: label === k ? `its env ${k} is not text` : 'an env value is not text' }
    if (ENV_FAMILIES.test(k)) return { why: `its env sets ${label}, which changes what runs` }
    if (!ENV_SHAPE.test(k)) return { why: `its env sets ${label}, which is not a name Talos lets through` }
  }
  if (!('env' in ctx.caches)) return { why: ctx.caches.why }
  return {
    def: {
      ...def,
      command: ctx.launcher,
      // the real path, as checked: a path through links could be re-pointed by a session (a venv's python runs as its base interpreter)
      args: [ctx.mcpCwd, '--', real, ...(args as string[])],
      env: { ...Object.fromEntries(Object.entries(env).filter(([k]) => !ENV_DROPPED.has(k))), ...ctx.caches.env },
    },
  }
}

/** An absolute path in single quotes as the first word of a line, and a whole word. */
const QUOTED_PROGRAM = /^'(\/[^']*)'(?=\s|$)/

/** An http or sse server: copied as it is; a `headersHelper` (a program Claude Code runs) must pass the same command rule. */
function remote(def: Json, ctx: HardenCtx): { def: Json } | { why: string } {
  if (def.headersHelper === undefined) return { def }
  const line = strOf(def.headersHelper)
  if (line === null) return { why: 'its headersHelper is not a plain command' }
  // the program's path alone may be in single quotes (a folder with a space), as the shell reads it: it is read without them
  const quoted = QUOTED_PROGRAM.exec(line)
  const tail = quoted ? line.slice(quoted[0].length) : line
  if (SHELL_META.test(`${quoted?.[1] ?? ''}${tail}`)) return { why: 'its headersHelper is not a plain command' }
  if (hasNonAscii(line)) return { why: 'its headersHelper has a character outside plain ASCII' }
  const after = tail.split(/\s+/).filter(Boolean)
  const [program, ...rest] = quoted ? [quoted[1] as string, ...after] : after
  if (tooManyPaths(rest)) return { why: 'its headersHelper holds more paths than can be checked' }
  // one program by an absolute path (no lookup on the PATH), outside every folder a session can write by the name written and by where it leads
  const found = program?.startsWith('/') ? resolveProgram(program, ctx) : null
  if (
    !found ||
    !outside(found.real, ctx.writable, ctx.platform) ||
    ctx.writable.some((d) => under(foldName(found.written, ctx.platform), foldName(d, ctx.platform)))
  )
    return { why: 'its headersHelper is not a program a session cannot write' }
  const real = found.real
  const names = [lc(basename(program as string)), lc(basename(real))]
  if (names.some((n) => RUNNERS.test(n))) return { why: 'its headersHelper starts a runner' }
  if (names.some(startsProgram) || startsFromArguments(rest, false))
    return { why: 'its headersHelper starts another program' }
  const download = downloadProblem(names, rest)
  if (download) return { why: download.replace('its command', 'its headersHelper') }
  // it runs in the session's folder: no relative argument (a file there is the session's), no -m
  for (const a of rest) {
    if (a === '-m') return { why: 'its headersHelper runs a module' }
    if (!a.startsWith('-') && !isAbsolute(a))
      return { why: 'its headersHelper has an argument that is not an absolute path or a flag' }
    const bad = argProblem(a, false, ctx) ?? pieceProblem(a, ctx)
    if (bad) return { why: bad }
  }
  // run through Talos's launcher, so the helper gets the same TMPDIR and no DEVELOPER_DIR or SDKROOT (Claude Code gives a helper its own environment);
  // Claude Code reads the line with a shell, so each word is written as ShellLine does (a plain space in a path: one single-quoted word); a shell mark is a reason
  if (quoteWord(ctx.launcher) === undefined || quoteWord(ctx.mcpCwd) === undefined)
    return { why: 'the Talos folder’s path has a character Talos can’t run safely' }
  const words = [ctx.launcher, ctx.mcpCwd, '--', real, ...rest].map(quoteWord)
  if (words.some((w) => w === undefined))
    return { why: 'its headersHelper uses a shell character Talos can’t run safely' }
  return { def: { ...def, headersHelper: words.join(' ') } }
}

const fill = (v: unknown, env: HardenCtx['env']): { value: unknown } | { why: string } => {
  if (typeof v === 'string') return expandVars(v, env)
  if (Array.isArray(v)) {
    const out: unknown[] = []
    for (const x of v) {
      const r = fill(x, env)
      if ('why' in r) return r
      out.push(r.value)
    }
    return { value: out }
  }
  if (isObject(v)) {
    const out: Json = {}
    for (const [k, x] of Object.entries(v)) {
      const r = fill(x, env)
      if ('why' in r) return r
      out[k] = r.value
    }
    return { value: out }
  }
  return { value: v }
}

/**
 * One server definition, checked for a locked session: `{ def }` is what goes into the file (a stdio server rewritten to run through
 * the launcher, with its program as an absolute path and the owner's caches), `{ why }` leaves it out. `${VAR}` is filled in here,
 * before any other check, so a path is judged as the real path it will be. The entry of `talos-app` is not for this function: it is
 * checked whole by talosEntryProblem and refuses the start.
 */
export function hardenMcpEntry(def: Json, ctx: HardenCtx): { def: Json } | { why: string } {
  const kind = def.type
  if (kind === 'http' || kind === 'sse') return remote(def, ctx)
  if (kind !== undefined && kind !== 'stdio') return { why: 'it is not a kind of server Talos can check' }
  const filled = fill({ command: def.command, args: def.args, env: def.env }, ctx.env)
  if ('why' in filled) return filled
  return stdio({ ...def, ...(filled.value as Json) }, ctx)
}
