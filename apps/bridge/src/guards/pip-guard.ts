// pip, ensurepip and `python -m pip` must never run against the Talos app's own python (<home>/python; TALOS_PYTHON is its python/bin/python3).
// Every hook, kit script and restricted job runs that interpreter as the owner's guards, so a package installed into its tree (or a .pth
// file dropped in its site-packages) would run a session's code inside every guard. The refusal is by what the command would RUN: the
// interpreter a pip, `python -m pip` or `-m ensurepip` resolves to (an explicit path, else the first match on PATH, else a pip script's own
// `#!` line) is the app's, or the command names the tree and runs pip or ensurepip at all (`pip install --target <home>/python/...`).
import { closeSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { realFileOrNull } from '../real-file.ts'
import { isShim } from '../talos-python.ts'

type Env = Record<string, string | undefined>

/** The folders of the Talos home that hold the app's code, which a session may read and never write: the updater's and the python's. */
export const appHomeDirs = (home: string): string[] =>
  ['auto-update', 'python', '.python-staging', '.python.lock'].map((n) => join(home, n))

const WRAPPERS = new Set(['sudo', 'env', 'command', 'exec', 'nohup', 'time', 'nice', 'timeout', 'xargs', 'caffeinate'])
const PIP_PROGRAM = /^(?:pip(?:\d+(?:\.\d+)?)?|ensurepip)$/
const PY_PROGRAM = /^python(?:\d+(?:\.\d+)?)?$/

/** A folder's real path (the python tree), or where it would be. */
const realDir = (p: string): string => {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}
/** A file's real path (links followed, never another hard-linked name of it: real-file.ts), or where it would be. */
const realFile = (p: string): string => realFileOrNull(p) ?? resolve(p)

const inside = (p: string, root: string) => p === root || p.startsWith(`${root}/`)

/**
 * Where a program word leads: its path (links resolved) when it has a slash, else the first executable of that name on PATH. The app's
 * stand-ins (agent-bin, first on PATH) hand over to a real one further on, so that one is the answer; with none, the stand-in is.
 */
function resolveProgram(word: string, env: Env, cwd: string): string | undefined {
  if (word.includes('/')) return realFile(isAbsolute(word) ? word : resolve(cwd, word))
  let standIn: string | undefined
  for (const d of (env.PATH ?? '').split(delimiter)) {
    if (!d || !isAbsolute(d)) continue
    const p = join(d, word)
    try {
      if (!statSync(p).isFile()) continue
    } catch {
      continue
    }
    if (standIn === undefined) {
      if (basename(d) !== 'agent-bin') return realFile(p)
      standIn = p
    } else if (dirname(d) !== dirname(dirname(standIn)) && basename(d) !== 'agent-bin' && !isShim(p, env))
      return realFile(p)
  }
  return standIn && realFile(standIn)
}

/** The interpreter named on the first line of a script (`#!/path/python3`, or `#!/usr/bin/env python3` resolved on PATH), if it has one. */
function shebangInterpreter(file: string, env: Env): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    const b = Buffer.alloc(200)
    const n = readSync(fd, b, 0, 200, 0)
    const line = b.subarray(0, n).toString('latin1').split('\n')[0] ?? ''
    if (!line.startsWith('#!')) return undefined
    const w = line.slice(2).trim().split(/\s+/)
    const prog =
      w[0] === '/usr/bin/env' || w[0]?.endsWith('/env') ? w.find((x, i) => i > 0 && !x.startsWith('-')) : w[0]
    return prog ? resolveProgram(prog, env, '/') : undefined
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** The module a `python` command runs with -m (`-m pip`, `-mpip`), or undefined. */
function dashM(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string
    if (a === '-m') return args[i + 1]
    if (/^-[A-Za-z]*m./.test(a) && !a.startsWith('--')) return a.slice(a.indexOf('m') + 1)
  }
  return undefined
}

/** Shell words with the quotes taken off (`"$X"`, `'a b'`, `-m "pip"`); a quote left open runs to the end. */
function shellWords(s: string): string[] {
  const out: string[] = []
  let cur = ''
  let has = false
  let q = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string
    if (q) {
      if (c === q) q = ''
      else if (c === '\\' && q === '"' && i + 1 < s.length) cur += s[++i]
      else cur += c
    } else if (c === '"' || c === "'") {
      q = c
      has = true
    } else if (/\s/.test(c)) {
      if (has || cur) out.push(cur)
      cur = ''
      has = false
    } else {
      cur += c
      has = true
    }
  }
  if (has || cur) out.push(cur)
  return out
}

/** Shell keywords that start a command without being one. */
const KEYWORDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'do',
  'done',
  'while',
  'until',
  'for',
  '!',
  '{',
  '}',
  'case',
  'esac',
])
/** The options of each wrapper that take a value (their next word is not the command). */
const VALUE_OPTS: Record<string, string[]> = {
  nice: ['-n'],
  timeout: ['-k', '-s'],
  env: ['-u', '-C', '-S'],
  sudo: ['-u', '-g', '-C', '-h', '-p'],
  xargs: ['-n', '-I', '-P', '-d', '-E'],
  exec: ['-a'],
  caffeinate: ['-t', '-w'],
}
/**
 * What a session is told instead of starting one of Apple's install-dialog stubs (a Mac with no command line tools): `git`, `make`, `cc` ...
 * The words of the app's stand-in (apps/desktop/Resources/python-agent/git) and of kit/hooks/pre-tool-guard.py: keep the three the same.
 */
const stubLine = (name: string): string =>
  /^(?:python|pip)/.test(name)
    ? `Apple's own ${name} isn't installed on this Mac. Write plain python3, without a folder: that one works.`
    : `${name} isn't installed on this Mac: it has no Apple developer tools. Work without them: python3 and curl are here, code can be downloaded as a .tar.gz, and programs ready-made. Only if nothing else will do, tell the person in one plain sentence what needs Apple's free developer tools, and ask before you open the installer (xcode-select --install).`
const SHELL_PROGRAM = /^(?:ba|z|da|k)?sh$/
const PIP_MODULE = /^(?:ensurepip|pip)(?:\.|$)/
const PIP_IN_CODE = /import\s+pip|from\s+pip|pip\.(?:main|_internal)|ensurepip/
const APP_PYTHON_WORD = /^\$\{?TALOS_PYTHON\}?$/

/** The command word of a segment: past assignments, keywords and wrappers (with their options and, for timeout, its duration). */
function commandStart(w: string[]): number {
  let i = 0
  for (;;) {
    const t = w[i]
    if (t === undefined) return i
    if (/^[A-Za-z_]\w*=/.test(t) || KEYWORDS.has(t)) {
      i++
      continue
    }
    const b = t.split('/').pop() as string
    if (!WRAPPERS.has(b)) return i
    i++
    const vals = VALUE_OPTS[b] ?? []
    while (w[i]?.startsWith('-')) i += vals.includes(w[i] as string) ? 2 : 1
    if (b === 'timeout' && /^\d/.test(w[i] ?? '')) i++
  }
}

/**
 * The refusal when `cmd` would run pip or ensurepip against the app's python tree, or start one of Apple's stubs, else undefined. `home` is the real Talos home.
 * TALOS_PYTHON counts as the app's python wherever it is.
 */
export function pipIntoApp(
  cmd: string,
  home: string,
  env: Env = process.env,
  cwd: string = process.cwd(),
): { deny: string } | undefined {
  const tree = realDir(join(home, 'python'))
  const appPy = env.TALOS_PYTHON && isAbsolute(env.TALOS_PYTHON) ? realFile(env.TALOS_PYTHON) : undefined
  const isApp = (p: string | undefined) => p !== undefined && (inside(p, tree) || p === appPy)
  const deny = `Talos guard: pip and ensurepip would install into the Talos app's own python (${join(home, 'python')}), which every hook and guard runs. A session never changes it; for packages use a virtual environment with its own Python (\`uv venv\`, then \`uv pip install\`).`
  const names = /(?:^|[^A-Za-z0-9_])(?:pip(?:\d+(?:\.\d+)?)?|ensurepip)(?![A-Za-z0-9_-])/.test(cmd)
  // the tree named together with pip or ensurepip anywhere (`pip install --target <tree>/lib/...`, `--prefix`, `-t`)
  if (names && (cmd.includes(join(home, 'python')) || cmd.includes(tree))) return { deny }
  let stub: string | undefined // the refusal is this stub's, not pip's
  // does one command string (and the strings of any `sh -c` inside it, to a depth of two) run pip or ensurepip with the app's python?
  const scan = (text: string, depth: number): boolean => {
    if (depth < 2)
      for (const m of text.matchAll(
        /(?:^|[\s;&|(])(?:ba|z|da|k)?sh\b(?:\s+-[A-Za-z-]+)*?\s+-[A-Za-z]*c[A-Za-z]*\s+("(?:[^"\\]|\\.)*"|'[^']*')/g,
      ))
        if (scan(shellWords(m[1] as string)[0] ?? '', depth + 1)) return true
    for (const seg of text.split(/[;&|\n`]+|\$\(|[()]/)) {
      const w = shellWords(seg)
      const i = commandStart(w)
      const prog = w[i]
      if (!prog) continue
      const args = w.slice(i + 1)
      const base = prog.split('/').pop() as string
      if (depth < 2 && SHELL_PROGRAM.test(base)) {
        const c = args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a))
        if (c >= 0 && args[c + 1] !== undefined && scan(args[c + 1] as string, depth + 1)) return true
      }
      const program = resolveProgram(prog, env, cwd)
      // the app's stand-in for the others says the same itself; `size = 4` in a text that is written to a file is no command
      const says = base !== 'git' && program !== undefined && basename(dirname(program)) === 'agent-bin'
      if (program && !says && isShim(program, env)) {
        stub = base
        return true
      }
      const appWord = APP_PYTHON_WORD.test(prog)
      if (PIP_PROGRAM.test(base)) {
        if (isApp(program) || (program && isApp(shebangInterpreter(program, env)))) return true
      } else if (appWord || PY_PROGRAM.test(base)) {
        const m = dashM(args)
        const k = args.indexOf('-c')
        const code = k >= 0 ? args.slice(k + 1).join(' ') : ''
        if ((m !== undefined && PIP_MODULE.test(m)) || PIP_IN_CODE.test(code))
          if (appWord || isApp(program)) return true
      }
    }
    return false
  }
  return scan(cmd, 0) ? { deny: stub ? stubLine(stub) : deny } : undefined
}
