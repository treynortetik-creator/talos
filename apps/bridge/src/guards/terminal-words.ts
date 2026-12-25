import { basename } from 'node:path'
import { COMMANDS } from '../talos.ts'
import { parseCommands, WRAPPERS } from './shell-words.ts'

// Case does not matter: the Mac's usual disk ignores it, so `SCRIPT` and `TALOS-APP` run the same programs.
export const FAKE_TTY =
  /\b(?:script|unbuffer|expect|faketty|socat|pexpect|ptyprocess|tmux|screen|systemd-run)\b|\bpty\b|openpty|forkpty|posix_openpt|\bptmx\b|\bssh\b[^|;&]*\s-\w*t/i
// Accept shell words and quoted argv lists in interpreter one-liners; talos.ts, cli.ts and cli-main.ts are the entry files.
const SUPERVISE_START =
  /\b(?:talos-app|talos(?:\.ts)?|cli(?:-main)?\.ts)['",\s]+supervise['",\s]+start(?=$|[\s'",);&|\]\\])/i
// The session is told apart by CLAUDECODE; any text that names it, or empties the whole environment, is a disguise.
const NAMES_CLAUDECODE = /CLAUDECODE/i
const CLEARS_ENV = /\benv\s+(?:\S+\s+){0,8}?(?:-[a-z]*i[a-z]*|-|--ignore-environment)(?=\s|$)/i
const GATED_NAMES = COMMANDS.filter((c) => c.needs_terminal)
  .map((c) => c.name.split(' ')[0])
  .filter((n, i, all) => all.indexOf(n) === i)
  .join('|')
export const LOOSE_GATED = new RegExp(
  `\\b(?:talos-app|talos(?:\\.ts)?|cli(?:-main)?(?:\\.ts)?)\\W+(?:${GATED_NAMES})\\b`,
  'i',
)

/** The text with line splits joined and quotes and backslashes dropped, so `s"cript"` and `super''vise` read as the words they spell. */
export const plainText = (cmd: string): string => cmd.replace(/\\\n/g, '').replace(/['"\\]/g, '')

/** What only starts the command that follows it: wrappers, shells, runners and the shell's own words. */
const STARTERS = new Set([
  ...WRAPPERS,
  ...['setsid', 'arch', 'ionice', 'coproc', 'watch', 'trap'],
  ...['sh', 'bash', 'zsh', 'dash', 'ksh', 'eval', 'source', '.'],
  ...['bun', 'bunx', 'node', 'deno', 'tsx', 'npx', 'npm', 'pnpm', 'yarn', 'run', 'dlx', 'x'],
  ...['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{'],
])
/** Their options that take the next word as a value. */
const TAKES_VALUE = /^(?:-[uCgIdaLP]|--unset|--chdir|--user|--group|--cwd|--signal)$/
/** What the shell fills in: a variable, a command's output, braces, a file name pattern (`@(` and its like are cut at the bracket). */
const FILLED_IN = /[${*?[]|[@+!]$/

/** The words with redirections (`>file`, `2> file`, `<file`) taken out: they may stand anywhere in a command. */
function withoutRedirects(words: string[]): string[] {
  const out: string[] = []
  for (let k = 0; k < words.length; k++) {
    const w = words[k] as string
    const at = /\s/.test(w) ? -1 : w.search(/\d*[<>]/)
    if (at !== 0) out.push(at < 0 ? w : w.slice(0, at))
    if (at >= 0 && /[<>|&]$/.test(w)) k++
  }
  return out
}

/**
 * Whether these words run Talos's program with a command name the shell would put together. `talos`: is it this word? A word
 * with spaces (`bash -c`, `eval`) is a command line of its own; after any other program come only that program's words.
 */
function filledIn(words: string[], talos: (w: string) => boolean, depth: number): boolean {
  let piped = false
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string
    if (talos(w)) {
      const name = words.slice(i + 1).find((x) => !x.startsWith('-'))
      return name === undefined ? piped : FILLED_IN.test(name)
    }
    const base = basename(w).toLowerCase()
    if (base === 'xargs') piped = true
    if (TAKES_VALUE.test(w) && !talos(words[i + 1] ?? '')) i++
    else if (/^[A-Za-z_]\w*=|^-|^\d+[smhd]?$/.test(w) || STARTERS.has(base)) continue
    else if (/\s/.test(w)) return hidesCommandName(w, depth + 1)
    else if (base === 'find')
      return words.some((x, k) => /^-(?:exec|ok)(?:dir)?$/.test(x) && filledIn(words.slice(k + 1), talos, depth))
    else return false
  }
  return false
}

/** Talos's program is run with a command name that is not written out, so no rule here can tell which command it is. */
function hidesCommandName(text: string, depth = 0): boolean {
  if (depth > 4) return false
  const cmd = text.replace(/`([^`]*)`/g, '$($1)').replace(/&>/g, '>')
  if ([...cmd.matchAll(/\$\(([^)]*)\)/g)].some((m) => hidesCommandName(m[1] ?? '', depth + 1))) return true
  // `cli.ts` is a name any project may use: Talos's own only where the text names its folder
  const program = /bridge\/src/i.test(cmd) ? /^(?:talos|cli|cli-main)(?:\.ts)?$/i : /^talos(?:\.ts)?$/i
  const talos = (w: string) => program.test(basename(w)) || /^talos-app$/i.test(basename(w))
  return parseCommands(cmd).some(({ words }) => filledIn(withoutRedirects(words), talos, depth))
}

/**
 * The own-window enrolment pins a device with nobody comparing words. Refused: any text with the start of the command's
 * name or the name of the function that runs it, a word that ends in its last part after something the shell fills in, and
 * Talos's program run with a command name that is not written out. It reads text, so it cannot be complete: a program name that
 * is itself a variable or an alias, a script file, or encoded text passes. SECURITY.md says so.
 */
export function ownWindowRefusal(cmd: string): string | undefined {
  const plain = plainText(cmd)
  if (/enroll-own|cmdOwnWindow|[$})\]][^\s/]*own-window(?![\w.-])/i.test(plain))
    return 'Talos guard: `enroll-own-window` is run by the Talos app, never by a session.'
  return hidesCommandName(cmd.replace(/\\\n/g, ''))
    ? 'Talos guard: write the name of the Talos command out (no variable, braces or pattern in it), so the guard can read it.'
    : undefined
}

export function disguisesSupervisorStart(cmd: string): boolean {
  const joined = cmd.replace(/\\\n/g, '')
  const plain = plainText(cmd)
  if (!SUPERVISE_START.test(plain) && !SUPERVISE_START.test(joined)) return false
  if (NAMES_CLAUDECODE.test(plain) || CLEARS_ENV.test(plain)) return true
  const cmds = parseCommands(joined)
  if (cmds.length === 1 && /^(?:grep|egrep|fgrep|rg)$/i.test(cmds[0]?.words[0] ?? '') && !/[<>|`$]/.test(joined))
    return false
  return FAKE_TTY.test(plain) || FAKE_TTY.test(joined)
}
