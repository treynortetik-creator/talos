// The names a locked MCP entry may not start (the OS sandbox's extra lock, guards/os-sandbox-mcp-harden.ts): shells, interpreters, runners and
// wrappers, and the rules that read a word piece by piece. The Mac twin is OsSandboxMcpNames.swift; both hold the same lists and make the same
// decisions (the shared recipe and golden in apps/desktop/Tests/Fixtures/os-sandbox pin them). Pure: nothing here writes.
import { basename, isAbsolute } from 'node:path'
import { realFileSync } from '../real-file.ts'

/**
 * Programs that start another program from their own arguments: a server through one is not what its entry says. The same list is
 * in OsSandboxMcpHarden.swift, word for word; every name here runs a command it is given, and nothing else is in it.
 */
export const WRAPPERS = new Set([
  // run the command after their own options
  'env',
  'nohup',
  'xargs',
  'timeout',
  'nice',
  'stdbuf',
  'busybox',
  'sudo',
  'doas',
  'exec',
  'command',
  // macOS and BSD: keep the Mac awake around a command, pick a CPU type, time a command, record a command's terminal, run what `-exec` names
  'caffeinate',
  'arch',
  'time',
  'script',
  'find',
  // macOS developer and system tools that start a program named in their arguments (a developer-tool shim, a sandbox profile, a job, a scheduling class, an app with arguments)
  'xcrun',
  'sandbox-exec',
  'launchctl',
  'open',
  'taskpolicy',
  // start the command in another root, session, lock or terminal
  'chroot',
  'setsid',
  'flock',
  'lockf',
  'ssh-agent',
  'unbuffer',
  'screen',
  'tmux',
  // repeat or fan out a command
  'watch',
  'parallel',
  // set priority, CPU or namespace for a command, or run it as another user or group
  'ionice',
  'chrt',
  'taskset',
  'numactl',
  'setpriv',
  'unshare',
  'nsenter',
  'sg',
  'su',
  'runuser',
  'pkexec',
  'fakeroot',
  'systemd-run',
  // debuggers and tracers: they start the program they are given
  'dtruss',
  'dtrace',
  'xctrace',
  'leaks',
  'lldb',
  'gdb',
  'valgrind',
  'strace',
  'ltrace',
  // Homebrew's coreutils and findutils names for the ones above
  'gtimeout',
  'genv',
  'gnice',
  'gnohup',
  'gstdbuf',
  'gxargs',
  'gfind',
])
export const SHELLS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'csh',
  'tcsh',
  'nu',
  'xonsh',
  'elvish',
  'mksh',
  'ash',
  'yash',
])
/** Interpreters: a program that runs the code it is given. As a stdio command with a script file one is kept; behind another program, or as a headersHelper, never. */
export const INTERPRETERS =
  /^(?:python[\d.]*|node|nodejs|bun|deno|perl[\d.]*|ruby[\d.]*|lua[\d.]*|luajit|php[\d.]*|osascript|awk|gawk|mawk|nawk|tclsh[\d.]*|wish[\d.]*|rscript|expect|swift|julia|pwsh|groovy|escript|racket|guile|irb|jshell|pypy[\d.]*|r|java)$/
export const RUNNERS = /^(?:npx|uvx|bunx|pnpx|npm|pnpm|yarn|uv|pipx|bun|deno)$/
/** python and pypy, by version (`python3.12`, `pypy3.10`): the interpreters whose `-c`, `-m` and `-X` are read. */
export const PYTHON = /^(?:python|pypy)[\d.]*$/

/**
 * A character a shell reads (a quote, a backslash, `;`, `&`, `|`, `<`, `>`, `$`, a backtick, a glob or bracket character, `!`, `#`, `~`, a line break). A headersHelper line
 * holding one is refused, and so is a stdio argument: a program given such a word may hand it to a shell, which then reads another name out of it (`'sh'`, a backslash before the s, and `s""h` are
 * `sh`). The Mac twin is OsSandboxMcpNames.shellMeta; the two hold the same characters.
 */
export const SHELL_META = /[;&|<>$`\\"'*?(){}[\]!#~\n\r]/
/** A whole argument that is a plain https address: none of its characters hides a name, so it is read though it holds `?`, `#` or `=`. Case-sensitive; the Mac twin is OsSandboxMcpNames.plainHttpsURL. */
export const PLAIN_HTTPS_URL = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?(\/[A-Za-z0-9._%/=?#+:@,-]*)?$/
const CUT = /[ \t\n\v\f\r=:,;&|<>$`\\"'*?(){}[\]!#~]/g
const PIECE_SEPARATORS = new RegExp(`${CUT.source}+`)

/** A character outside plain ASCII: the disk folds some of them onto ASCII letters (U+017F, a long s, is an `s`), so a name holding one is not read. */
export const hasNonAscii = (s: string): boolean => /[\u0080-\uFFFF]/.test(s)

/** A name as the lists read it: ASCII capitals lower-cased (the Mac's disk does not tell `ARCH` from `arch`). */
export const lc = (n: string): string => n.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32))
/** Does this program name start another program from what it is given, or run code written to it? */
export const startsProgram = (n: string): boolean => WRAPPERS.has(n) || SHELLS.has(n) || INTERPRETERS.test(n)

/**
 * Is this folder itself written anywhere in the word? Only for a folder whose path holds a character a word is cut at (a space), which the pieces
 * cannot show whole. Doubled slashes count as one; the leading `/` may be missing; the name must end there (the end, a `/` or such a character).
 * Both come folded as the disk compares names.
 */
export function namesFolder(word: string, folder: string): boolean {
  const text = word.replace(/\/{2,}/g, '/')
  const bare = folder.slice(1)
  if (!PIECE_SEPARATORS.test(bare)) return false
  for (let i = text.indexOf(bare); i >= 0; i = text.indexOf(bare, i + 1)) {
    const next = text.charAt(i + bare.length)
    if (next === '' || next === '/' || PIECE_SEPARATORS.test(next)) return true
  }
  return false
}

/**
 * The pieces of a word: the word itself; the parts between spaces, `=`, `:`, `,` and the characters a shell reads (`ProxyCommand=sh /x/evil`, `a:b,c`); and, for each
 * of those that is a short flag with its value glued on (`-cpython3`), that value. A command line written into one word is so read word by word.
 */
export function pieces(word: string): string[] {
  const out = [word, ...word.split(PIECE_SEPARATORS).filter((p) => p !== '')]
  for (const p of [...out]) if (/^-[A-Za-z]./.test(p)) out.push(p.slice(2))
  return out
}

/**
 * Every stretch of a word that may be a path, one with a space in its name included: from the start of the word or right after any character a word is
 * cut at (or an `@`), to before any such character or the end; those holding a `/` or starting with `~`, and a glued flag's value. Null: too many to check.
 */
export function pathStretches(word: string): string[] | null {
  if (!word.includes('/') && !word.includes('~')) return []
  const cuts = [...word.matchAll(CUT)].map((m) => m.index)
  const starts = [0, ...[...word].flatMap((c, i) => (c === '@' || c.search(CUT) === 0 ? [i + 1] : []))]
  const ends = [...cuts, word.length]
  if (starts.length * ends.length > STRETCH_LIMIT) return null
  const out: string[] = []
  for (const a of starts)
    for (const b of ends) {
      const p = word.slice(a, b)
      if (p.includes('/') || p.startsWith('~')) out.push(p)
    }
  for (const p of [...out]) if (/^-[A-Za-z]./.test(p)) out.push(p.slice(2))
  return out
}
/** Starts times ends: a word with up to 63 cut characters is checked, one with more is refused. */
const STRETCH_LIMIT = 4096

/**
 * Are these too many to check? Looking up a path costs by its folders, so the count is the `/` in every stretch of every word, summed (pathStretches;
 * counted without building one). It is asked before anything is looked up.
 */
export function tooManyPaths(words: readonly string[]): boolean {
  let cost = 0
  for (const word of words) {
    let starts = 1
    let ends = [...word.matchAll(CUT)].length + 1
    for (const c of word) {
      if (c.search(CUT) === 0) {
        starts++
        ends--
      } else if (c === '@') starts++
      else if (c === '/') cost += starts * ends
    }
  }
  return cost > PATH_BUDGET
}
const PATH_BUDGET = 20_000

/**
 * Is any word (or any piece of one) a shell, an interpreter or a wrapper, by its name or, for an absolute path that exists, the name of the file it leads to?
 * The program a wrapper starts is among its arguments, so a wrapper missing from the list is still caught here. One word is let through: `exec` as an
 * argument of npm or pnpm (`npm exec pkg`, `pnpm exec pkg`), where it is the runner's own subcommand; what it starts is another word here.
 */
export function startsFromArguments(words: readonly string[], execOk: boolean): boolean {
  for (const w of words) {
    if (execOk && w === 'exec') continue
    for (const p of [...pieces(w), ...(pathStretches(w) ?? [])]) {
      // the single letter `r` (the R language) is a name only as a bare whole word: the last part of `ssh://h/r`, or the tail of `-vr`, is a letter (R by a path that exists is caught below)
      const name = lc(basename(p))
      if (startsProgram(name) && (name !== 'r' || (p === w && !p.includes('/')))) return true
      if (!isAbsolute(p)) continue
      try {
        if (startsProgram(lc(basename(realFileSync(p))))) return true
      } catch {}
    }
  }
  return false
}

/** The option of a runner that takes a whole shell line (`npx -c`, `npm exec --call`, `pnpm exec --shell-mode`), by any spelling the runner reads: `-c` in a cluster, a long name or a shortened one. */
export function runnerLineOption(a: string): boolean {
  if (/^-[A-Za-z]*c/.test(a)) return true
  if (!a.startsWith('--')) return false
  const name = a.slice(2).split('=')[0] as string
  return name.length >= 2 && ('call'.startsWith(name) || 'shell-mode'.startsWith(name))
}
