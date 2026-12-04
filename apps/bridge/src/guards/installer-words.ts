// Which Bash commands a Talos agent session may not give. Spellings of "run install.sh with --apply" cannot be listed (a shell reads it from
// its input, a variable, a runner, a glob, a brace), so this does not parse commands: ANY command whose text names install.sh, or a glob or
// brace word that could expand to it, is refused. The one exception is the plan itself, exactly: `./install.sh` or `bash install.sh` (with a
// literal path) followed only by literal plan flags, with no other command on the line.
// BEST EFFORT, not a boundary (the owner's rule is capability over safety): a name built at run time, or an existing link or copy under
// another name, is not seen (docs/FOLLOWUPS.md, "The install.sh guard is best effort").
// Applies only where the guard hook loads (an agent session started by the app with <home>/guards/settings.json), never to a builder's own
// session in this repo. To read install.sh, a session uses the Read tool.
import { basename } from 'node:path'

/** The only flags a session may give install.sh (its plan, and where): none of them writes an agent folder. */
const PLAN_FLAGS = new Set(['--dry-run', '--no-app', '--no-tmux', '--no-chronos', '--help', '-h'])
const LITERAL_PATH = /^[A-Za-z0-9_./~:+@%=,-]+$/
const PLAIN_LINE = /^[A-Za-z0-9_./~:+@%=, -]+$/
const SHELL_WORDS = /[{}*?[\]$`]/
const NAME = 'install.sh'

/** The text names the installer: `install.s`, `install.` + a glob or brace, or a brace group holding `install`. */
const NAMES_INSTALLER = /install\.s|install\.[*?[{]|\{[^}]*install/

/** `word` with its first brace group expanded, recursively (at most 64 results): `in{stall,x}.sh` is `install.sh` and `inx.sh`. */
function expandBraces(word: string, limit = 64): string[] {
  const open = word.indexOf('{')
  if (open < 0) return [word]
  let depth = 0
  const commas: number[] = []
  for (let i = open; i < word.length; i++) {
    const c = word[i]
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) {
        if (!commas.length) return [word]
        const parts: string[] = []
        let from = open + 1
        for (const at of [...commas, i]) {
          parts.push(word.slice(from, at))
          from = at + 1
        }
        const out: string[] = []
        for (const p of parts)
          for (const rest of expandBraces(word.slice(0, open) + p + word.slice(i + 1), limit)) {
            out.push(rest)
            if (out.length >= limit) return out
          }
        return out
      }
    } else if (c === ',' && depth === 1) commas.push(i)
  }
  return [word]
}

/** A shell glob as a regular expression: `*`, `?` and `[...]`; every other character is itself. */
function globToRegExp(glob: string): RegExp {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string
    if (c === '*') re += '.*'
    else if (c === '?') re += '.'
    else if (c === '[') {
      const end = glob.indexOf(']', i + 2)
      if (end < 0) re += '\\['
      else {
        re += `[${glob
          .slice(i + 1, end)
          .replace(/^!/, '^')
          .replace(/\\/g, '\\\\')}]`
        i = end
      }
    } else re += c.replace(/[.+^${}()|\\/\]]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}

/** A word that could be, or (through braces and globs) expand to, a path whose last part is install.sh. A last part of glob characters only (`*`, `dist/*`) is not read as a name. */
function couldBeInstaller(word: string): boolean {
  return expandBraces(word).some((w) => {
    const last = basename(w)
    if (!/[A-Za-z0-9]/.test(last)) return false
    try {
      return globToRegExp(last).test(NAME)
    } catch {
      return false // a class the shell would not read as a glob (`[z-a]`)
    }
  })
}

/** The arguments of an install.sh run that a session may give it: only the plan flags, and --agent-dir with a literal path. */
export function installerArgsAllowed(args: string[]): boolean {
  for (let k = 0; k < args.length; k++) {
    const a = args[k] as string
    if (PLAN_FLAGS.has(a)) continue
    const next = args[k + 1]
    if (a === '--agent-dir' && next && !next.startsWith('-') && LITERAL_PATH.test(next) && !SHELL_WORDS.test(next)) {
      k++
      continue
    }
    return false
  }
  return true
}

/** Exactly the plan: `[path/]install.sh` or `bash|sh [path/]install.sh`, then literal plan flags, nothing else on the line. */
function isPlanLine(cmd: string): boolean {
  const line = cmd.trim()
  if (!PLAIN_LINE.test(line)) return false
  const words = line.split(/\s+/)
  const first = words[0] as string
  if (basename(first) === NAME) return installerArgsAllowed(words.slice(1))
  if ((first === 'bash' || first === 'sh') && words[1] !== undefined && basename(words[1]) === NAME)
    return installerArgsAllowed(words.slice(2))
  return false
}

/** True when this Bash command line must be refused to a session because it names, or could build by a glob or brace, install.sh. */
export function installerRefused(cmd: string): boolean {
  // a backslash-newline is a line continuation: it joins the name, so it is removed first
  const flat = cmd.toLowerCase().replace(/\\\r?\n/g, '')
  // quotes and backslashes inside a word do not change what the shell runs (`inst"all".sh`), so the text is also read without them
  const bare = flat.replace(/['"\\]/g, '')
  const names = (t: string) => NAMES_INSTALLER.test(t) || t.split(/[\s=;|&()<>:]+/).some(couldBeInstaller)
  if (!names(flat) && !names(bare)) return false
  return !isPlanLine(cmd)
}
