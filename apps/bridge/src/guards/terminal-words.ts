import { COMMANDS } from '../talos.ts'
import { parseCommands } from './shell-words.ts'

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
