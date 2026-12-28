// What Talos itself sees in a permission call, worked out by the bridge from the call alone, with no model. It rides beside the
// card from the first moment (`Card.seen`), never in its binding, so what the owner approves and signs is the same with or without
// it. The explanation (permission-explain.ts) comes later and can be talked round; nothing it says takes one of these away.
import { z } from 'zod'

/** Who a commit names as its author: `none`, git has no name or address there; `unclear`, the Mac can't tell. */
export const CommitAuthor = z.union([
  z.object({ name: z.string().min(1).max(100), email: z.string().min(1).max(100) }),
  z.enum(['none', 'unclear']),
])
export type CommitAuthorT = z.infer<typeof CommitAuthor>

/** The longest text of the agent's that stands on a card's face; a longer one is only in Details. */
export const AGENT_SAYS_MAX = 200
export const CardSeen = z.object({
  /** The home folder of the person whose Mac this is: only a folder under it is called "yours". */
  home: z.string().min(1).max(300).optional().catch(undefined),
  /** The Mac read the project's own git settings and hooks, and none of them makes a look more than a look. Absent from an older Mac. */
  git_looks: z.literal(true).optional().catch(undefined),
  /** The Mac looked at every name a pattern (`*`) in the command can bring: none is a link or reads like a secret. Absent: one may be, the session may have moved to another folder, or an older Mac. */
  plain_names: z.literal(true).optional().catch(undefined),
  /** Nothing was at the path of a file to write when the card was made. Absent: something is, the Mac can't tell, or an older Mac. */
  new_file: z.literal(true).optional().catch(undefined),
  /** A file was at the path of a file to write when the card was made. Absent: nothing was, the Mac can't tell, or an older Mac. */
  file_there: z.literal(true).optional().catch(undefined),
  /** The name of the folder each command starts in, in a session started as a project. Absent: another session, or an older Mac. */
  works_in: z.string().min(1).max(80).optional().catch(undefined),
  /** The call commits, in a session started as a project: the name and the address that go into it. Absent: no commit, another session, or an older Mac. */
  author: CommitAuthor.optional().catch(undefined),
  /** What the agent wrote about a command, by itself: the card's summary may have notes of Talos's in it. Absent: nothing, too long, or an older Mac. */
  says: z.string().min(1).max(AGENT_SAYS_MAX).optional().catch(undefined),
  /** Clauses that follow "this": "deletes files". An app that does not know one still shows it. */
  finds: z.array(z.string().min(1).max(200)).max(60),
})
export type CardSeenT = z.infer<typeof CardSeen>

/** The longest text these names are looked for in: nothing an agent writes may keep the Mac or the app busy. */
export const SEEN_TEXT_MAX = 20_000
export const TOO_LONG_FIND = 'This is too long for Talos to read whole.'
export const PATH_MAX = 4_096

/** What everyday work does too: the app says it without a warning mark, and the code stands beside it. */
export const QUIET_FINDS: ReadonlySet<string> = new Set([
  'changes files',
  'copies files',
  'writes to a file',
  "changes the project's files or history",
  'runs a program',
  'runs a small program that your agent wrote just now',
  'downloads from the internet',
  'runs a tool of this project',
])

const START_FILES =
  /(?<![\w.-])(?:\.(?:zshrc|zshenv|zprofile|zlogin|zlogout|bashrc|bash_profile|bash_login|bash_logout|bash_aliases|profile|login|logout|cshrc|tcshrc|kshrc|envrc|xprofile|xinitrc|gitconfig|oh-my-zsh|githooks|husky)(?![\w-])|\.config\/(?:fish|git|systemd|autostart)(?![\w-])|library\/launch(?:agents|daemons)(?![\w-])|etc\/(?:zshrc|zshenv|zprofile|zlogin|bashrc|profile|cron|periodic|paths|launchd|rc))|core\.hookspath|loginhook|\blogin item\b/iu
const SIGN_IN_FILES = /(?<![\w.-])\.ssh(?![\w-])|authorized_keys|(?<![\w.-])etc\/(?:ssh|sudoers|pam\.d)/iu
/** What tells the agent what to do or runs for it: its settings, hooks, skills, connectors and written instructions. */
const AGENT_FILES =
  /(?<![\w.-])(?:\.(?:claude|codex)(?![\w-])|\.mcp\.json(?![\w-])|claude_desktop_config\.json|(?:claude|claude\.local|agents|skill)\.md(?![\w-]))/iu

/** A hook or the settings inside a `.git` folder. Word by word, so many `.git/` in a row cost no more than one. */
const inGitFolder = (text: string): boolean =>
  text.split(/[\s'"]+/).some((word) => {
    const at = word.toLowerCase().indexOf('.git/')
    return at >= 0 && /\/(?:hooks|config)(?![\w-])/i.test(word.slice(at + 4))
  })

/** The words for each kind of control file: when the call writes it, and when a command only names it (it may just read it). */
const CONTROL = [
  [START_FILES, 'This file runs by itself later.', 'This can change what runs by itself later.'],
  [
    SIGN_IN_FILES,
    'This changes how this Mac signs in, or who can sign in to it.',
    'This can change how this Mac signs in, or who can sign in to it.',
  ],
  [AGENT_FILES, 'This changes how your agent works.', 'This can change how your agent works.'],
] as const
export const AGENT_FILE_FIND: string = CONTROL[2][1]

/**
 * The warnings for a start-up, sign-in or agent file: whole sentences, for a path a file tool writes or for the text of a command.
 * It reads names only: the bridge also asks for the path a link leads to.
 */
export function controlFileFinds(text: string, how: 'writes' | 'names'): string[] {
  if (how === 'writes' && text.length > PATH_MAX) return [TOO_LONG_FIND]
  const long = text.length > SEEN_TEXT_MAX
  const read = long ? text.slice(0, SEEN_TEXT_MAX) : text
  // a shell reads `.zsh""rc` as one name
  const all = how === 'names' ? `${read}\n${read.replace(/["'\\]/g, '')}` : read
  const found = CONTROL.filter(([files]) => files.test(all) || (files === START_FILES && inGitFolder(all)))
  return [...found.map(([, writes, names]) => (how === 'writes' ? writes : names)), ...(long ? [TOO_LONG_FIND] : [])]
}

export const DATA_FIND = 'can delete data'
/** Text without its `/* *\/` and `--` comments: a word may stand on either side of one. */
function withoutComments(sql: string): string {
  let out = ''
  let at = 0
  for (;;) {
    const from = sql.indexOf('/*', at)
    const to = from < 0 ? -1 : sql.indexOf('*/', from + 2)
    if (to < 0) break
    out += `${sql.slice(at, from)} `
    at = to + 2
  }
  return (out + sql.slice(at)).replace(/--[^\n]*/g, ' ')
}
const SQL_DELETES =
  /\bdrop\s+(?:table|database|schema|view|materialized|foreign|index|column|role|user|function|procedure|trigger|type|domain|extension|policy|sequence|owned|constraint)\b|\bdelete\s+from\b|\btruncate\s+table\b|^\s*truncate\s+\S/i
/** Whether a value given to a connector holds a database statement that deletes: DROP, DELETE, TRUNCATE or ALTER … DROP. */
export function deletesData(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(deletesData)
  if (value !== null && typeof value === 'object') return Object.values(value).some(deletesData)
  if (typeof value !== 'string') return false
  const text = value.slice(0, SEEN_TEXT_MAX)
  // the text as it is too: some databases run what stands in a comment
  return [text, withoutComments(text)].some((t) =>
    t.split(';').some((s) => SQL_DELETES.test(s) || (/\balter\s+[a-z]+\s/i.test(s) && /\bdrop\b/i.test(s))),
  )
}

/** A finding as a line of its own: a whole sentence as it is, a clause with a capital and a stop. */
/** The one sentence for all that Talos can't see, also for the words an older Mac has for it (they speak of code the card no longer shows). */
export const BLIND_FIND = "Talos can't see everything this does."
/** A step of the project, or a hook of its own that a commit, a push or a pull starts. */
export const PROJECT_CODE_FIND = "This runs the project's own code, which Talos can't check."
const OLD_BLIND = /not (?:all be )?shown|inside (?:other commands|a program)/
export const findSentence = (find: string): string =>
  find === 'downloads from the internet'
    ? 'Gets something from the internet.'
    : OLD_BLIND.test(find)
      ? BLIND_FIND
      : find.startsWith('can ')
        ? `This ${find}.`
        : /[.!?]$/.test(find)
          ? find
          : `${find.charAt(0).toUpperCase()}${find.slice(1)}.`
