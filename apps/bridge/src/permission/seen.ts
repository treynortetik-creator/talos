// What Talos itself sees in a call, put on the permission card the moment it is made (protocol permission-seen.ts): every finding of
// the floor for a command, and for a file tool whether it writes a start-up, sign-in or agent file, also through a link.
import { lstatSync } from 'node:fs'
import { basename, isAbsolute, normalize, resolve } from 'node:path'
import {
  AGENT_FILE_FIND,
  AGENT_SAYS_MAX,
  BLIND_FIND,
  type CardSeenT,
  controlFileFinds,
  ordinaryCommand,
  ordinaryFile,
  PATH_MAX,
  PROJECT_CODE_FIND,
  programFile,
  RUNS_FIND,
  readCommand,
  runnableFile,
  TOO_LONG_FIND,
} from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { WorkersReader } from '../worker/files.ts'
import {
  commandFolders,
  commandLeads,
  isFolder,
  type Leads,
  landsAt,
  leads,
  plainNames,
  programs,
} from './call-places.ts'
import { commitAuthor } from './commit-author.ts'
import { permissionFindings } from './explain-floor.ts'
import { explainRequestOf, findingsOf } from './explainer.ts'
import { resolvedPath } from './frontmatter-risk.ts'
import { gitOnlyLooks, gitRunsOwn, isGitLook } from './git-look.ts'

const WRITERS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const READERS = new Set(['Read', 'Grep', 'Glob'])
/** A call whose reading failed is never a call with nothing to say. */
const NOT_READ = 'could not be read by Talos'

const inside = (file: string, dir: string): boolean =>
  `${file.toLowerCase()}/`.startsWith(`${dir.toLowerCase().replace(/\/+$/, '')}/`)

const READS_AWAY = 'reads a different file, because a name here is a shortcut to another place'
const WRITES_AWAY = 'writes to a different file, because a name here is a shortcut to another place'

/** Whether a path names a file the app would call everyday; the home folder may be behind a link itself. */
const everyday = (userHome: string) => (f: string) =>
  ordinaryFile(f) || programFile(f, userHome) !== null || programFile(f, landsAt(userHome) ?? userHome) !== null

const agentFile = (file: string, agentDirs: readonly string[]): boolean =>
  agentDirs.some((d) => inside(file, d) || inside(file, resolvedPath(d)))

/** Whether writing there is something a write would warn of. A folder itself is no file: what goes into it is asked by name. */
const warnsAsTarget = (userHome: string, agentDirs: readonly string[]) => (to: string) =>
  controlFileFinds(to, 'writes').length > 0 ||
  runnableFile(to) ||
  agentFile(to, agentDirs) ||
  (!isFolder(to) && !everyday(userHome)(to))

/** A folder of keys and sign-ins: every name in it is one of them, however plain it reads. */
const KEY_FOLDER =
  /\/(?:\.(?:ssh|aws|gnupg|kube|docker|azure|password-store|config\/(?:gh|gcloud))|Library\/Keychains)(?:\/|$)/i
const inKeys = (folder: string | undefined): boolean => {
  if (folder === undefined) return false
  const at = landsAt(folder)
  return at === undefined || KEY_FOLDER.test(at)
}

function writeFinds(input: unknown, cwd: string | undefined, userHome: string, agentDirs: readonly string[]): string[] {
  const i = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>
  const out = new Set<string>()
  const content = [i.content, i.new_string].find((x) => typeof x === 'string') as string | undefined
  for (const p of [i.file_path, i.notebook_path]) {
    if (typeof p !== 'string' || p === '') continue
    if (p.length > PATH_MAX) {
      out.add(TOO_LONG_FIND)
      continue
    }
    const given = isAbsolute(p) ? normalize(p) : resolve(cwd ?? '/', p)
    const lands = landsAt(given) ?? given
    const look = (file: string) => {
      for (const f of controlFileFinds(file, 'writes')) out.add(f)
      if (agentFile(file, agentDirs)) out.add(AGENT_FILE_FIND)
    }
    for (const file of [p, given]) look(file)
    if (runnableFile(given, content)) out.add(RUNS_FIND)
    const named = out.size
    look(lands)
    if (runnableFile(lands, content)) out.add(RUNS_FIND)
    // a name the app would call an everyday file, that ends at one it would warn of
    const plain = everyday(userHome)
    const found = leads(p, cwd, cwd, userHome, (to) => (plain(p) || plain(given)) && !plain(to))
    if (found === 'unknown' || found === 'untold') out.add(BLIND_FIND)
    // where it lands has nothing more precise to say than the name had
    else if (found === 'away' && out.size === named) out.add(WRITES_AWAY)
  }
  return [...out]
}

/** What is at the path a file is written to, links followed: nothing (`new`) or a file (`file`). Undefined: something else, or it can't be told. */
function whatIsThere(input: unknown, cwd: string | undefined): 'new' | 'file' | undefined {
  const p = (input as { file_path?: unknown } | null)?.file_path
  if (typeof p !== 'string' || p === '' || p.length > PATH_MAX || (cwd === undefined && !isAbsolute(p)))
    return undefined
  const lands = landsAt(isAbsolute(p) ? p : resolve(cwd ?? '/', p))
  if (lands === undefined) return undefined
  try {
    return lstatSync(lands).isFile() ? 'file' : undefined
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'new' : undefined
  }
}

const leadFinds = (all: readonly Leads[]): string[] => [
  ...(all.includes('away') ? [READS_AWAY] : []),
  ...(all.includes('writes') ? [WRITES_AWAY] : []),
  ...(all.includes('unknown') || all.includes('untold') ? [BLIND_FIND] : []),
]

/** The folders and file a search pattern names before its first wildcard, from the folder it searches. */
function patternStart(pattern: unknown, path: unknown): string | undefined {
  if (typeof pattern !== 'string') return undefined
  const parts = pattern.split('/')
  const wild = parts.findIndex((p) => /[*?[{]/.test(p))
  const start = (wild < 0 ? parts : parts.slice(0, wild)).join('/')
  if (start === '') return undefined
  return typeof path === 'string' && !/^[/~]/.test(start) ? `${path}/${start}` : start
}

/** The names a file tool reads, followed to where they lead. */
function readFinds(tool: string, input: unknown, cwd: string | undefined, home: string): string[] {
  const i = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>
  // a search with no path goes through the agent's folder itself
  const searched = tool === 'Grep' && cwd !== undefined ? (i.path ?? '.') : i.path
  const names = [i.file_path, searched, tool === 'Glob' ? patternStart(i.pattern, i.path) : undefined]
  const filter = tool === 'Glob' ? i.pattern : tool === 'Grep' ? i.glob : undefined
  const loose = cwd === undefined && i.path === undefined && typeof filter === 'string' && !/^[/~]/.test(filter)
  return leadFinds([
    loose ? 'unknown' : undefined,
    ...names.map((p) => {
      if (typeof p !== 'string' || p.length > PATH_MAX) return undefined
      // an everyday document's name has to end at an everyday document
      return leads(p, cwd, cwd, home, (to) => p === i.file_path && ordinaryFile(p) && !ordinaryFile(to))
    }),
  ])
}

type Homes = Pick<BridgeContext['env'], 'home' | 'userHome' | 'claudeConfigDir'>

/** Whether the thread's session was started as a project: only then does each command start in `cwd` (supervisor/worker-spec.ts); another keeps an earlier `cd`. */
const asProject = (home: string, thread: string | undefined): boolean =>
  thread !== undefined && new WorkersReader(home).read()?.threads[thread]?.launched?.project !== undefined

/** What the agent wrote beside its command. The channel's call comes as JSON text; one that was cut has no words here. */
function ownWords(input: unknown): string {
  try {
    const words = (typeof input === 'string' ? JSON.parse(input) : input)?.description
    return typeof words === 'string' ? words.trim() : ''
  } catch {
    return ''
  }
}

/** `thread`: the proven thread whose session makes the call; none: Main. */
export function seenIn(tool: string, input: unknown, cwd: string | undefined, env: Homes, thread?: string): CardSeenT {
  let finds: string[] = []
  let looks = false
  let plain = false
  let author: CardSeenT['author']
  let there: ReturnType<typeof whatIsThere>
  let worksIn = ''
  let folders: (string | undefined)[] = tool === 'Bash' || READERS.has(tool) || WRITERS.has(tool) ? [cwd] : []
  const agentDirs = [env.home, ...(env.claudeConfigDir ? [env.claudeConfigDir] : [])]
  try {
    const json = typeof input === 'string' ? input : JSON.stringify(input ?? {})
    if (tool === 'Bash') {
      const command = explainRequestOf(tool, json, '').input
      folders = commandFolders(command, cwd, env.userHome)
      finds = [
        ...findingsOf({ tool, input: command, cwd }, env.userHome).map((f) => f.why),
        ...leadFinds(commandLeads(command, cwd, env.userHome, warnsAsTarget(env.userHome, agentDirs))),
        ...(ordinaryCommand(command) ? [] : controlFileFinds(command, 'names')),
      ]
      const all = programs(command, cwd, env.userHome)
      const git = all.filter((p) => isGitLook(p.words))
      looks = git.length > 0 && git.every((p) => gitOnlyLooks(p.words, p.cwd))
      if (git.length > 0 && !looks) finds.push(BLIND_FIND)
      if (asProject(env.home, thread)) {
        worksIn = basename(cwd ?? '')
        author = commitAuthor(command, cwd, env.userHome, env.home)
        plain = plainNames(command, cwd, env.userHome)
      }
      if (all.some((p) => gitRunsOwn(p.words, p.cwd))) finds.push(PROJECT_CODE_FIND)
    } else if (tool.startsWith('mcp__')) finds = permissionFindings(tool, json).map((f) => f.why)
    else if (READERS.has(tool)) finds = readFinds(tool, JSON.parse(json), cwd, env.userHome)
    else if (WRITERS.has(tool)) {
      finds = writeFinds(JSON.parse(json), cwd, env.userHome, agentDirs)
      if (tool === 'Write') there = whatIsThere(JSON.parse(json), cwd)
    }
  } catch {
    // a preview that was cut does not parse: the app then searches its text for the same names
    if (tool === 'Bash') finds = [NOT_READ]
  }
  if (folders.some(inKeys)) finds.push(BLIND_FIND)
  const says = tool === 'Bash' ? ownWords(input) : ''
  return {
    ...(env.userHome.length <= 300 ? { home: env.userHome } : {}),
    ...(says !== '' && says.length <= AGENT_SAYS_MAX ? { says } : {}),
    ...(looks ? { git_looks: true as const } : {}),
    ...(plain ? { plain_names: true as const } : {}),
    ...(there === 'new' ? { new_file: true as const } : {}),
    ...(there === 'file' ? { file_there: true as const } : {}),
    ...(worksIn !== '' && worksIn.length <= 80 ? { works_in: worksIn } : {}),
    ...(author === undefined ? {} : { author }),
    finds: [...new Set(finds)].slice(0, 60),
  }
}

/**
 * Whether a command is one the cards say only looks: Talos knows every program in it, and nothing it saw in it changes, sends or runs
 * anything. What it doesn't know is no.
 */
export function onlyLooks(command: string, cwd: string, env: Homes): boolean {
  // most commands: nothing is read from the disk. A document that `open` puts on the screen is more than a look
  if (/^\s*open\s/.test(command) || !readCommand(command, env.userHome, false, true)) return false
  const seen = seenIn('Bash', { command }, cwd, env)
  const read = readCommand(command, env.userHome, false, seen.git_looks)
  return read !== null && read.runs === false && read.writes.length === 0 && seen.finds.length === 0
}

/** What a card carries beside the call: what Talos saw, and that an explanation follows when an explainer is on. */
export const besideCall = (explains: boolean, ...call: Parameters<typeof seenIn>) => ({
  seen: seenIn(...call),
  ...(explains ? { explain: true } : {}),
})
