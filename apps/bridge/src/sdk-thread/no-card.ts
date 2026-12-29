// The calls of a Claude session that go through without a card (owner, 2026-12-27). Two kinds and no more:
//  1. Main is on "Auto": a project makes and changes files with the file tools, and plain folders, inside its own folder;
//  2. Main is on "Ask me" or "Auto": a call that Talos knows only to look, in Main and its threads; a thread also opens the files that were
//     sent to it (its own inbox folder, with Read only).
// A thread's own mode is Claude Code's `default` under both (supervisor/worker-spec.ts), so it is Main's mode of this moment that counts.
// Not Claude Code's own `acceptEdits`: that also deletes, copies and overwrites with commands, and writes package scripts and instruction files.
// Everything here says yes only when it is sure: `null` is a card, as before. A call that something else than the mode stopped (a rule of the
// owner's, a hook, a check of Claude Code's) is always the owner's to decide.
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk'
import { onlyReads, ordinaryText, plainPlace, wideFolder } from '@talos-app/protocol'
import { mainClaudeDir } from '../claude-dir.ts'
import { ppidViaPs } from '../permission/always-tools.ts'
import { landsAt, programs } from '../permission/call-places.ts'
import { hostedMainPids } from '../permission/main-sdk-proof.ts'
import { seenIn } from '../permission/seen.ts'
import { managedSettingsDir } from '../supervisor/worker-policy.ts'
import { inOwnInbox } from '../worker/inbox.ts'
import { projectSettingsFiles, readProjectCheck, sessionSettingsFolders } from '../worker/project-settings.ts'
import { MAIN_ASK_KEY, readMainLive } from './main-ask-proof.ts'

type Input = Record<string, unknown>
type Options = Parameters<CanUseTool>[2]

export type NoCardCall = {
  tool: string
  input: Input
  options: Options
  /** Where the session's commands run now, by Claude Code's own word (its PreToolUse hook). */
  at: string
  /** The folder the session was started in. */
  folder: string
  thread: string
  /** The mode the session runs in. */
  mode: string | undefined
  /** The mode Main runs in now. Unknown: every call asks. */
  main: string | undefined
  /** The session was started as a project. */
  project: boolean
  talosHome: string
  /** Where the threads' inbox folders are: the files a person sends to a thread. Absent: a look there asks. */
  inbox?: string
  /** The settings files the session loads: their ask rules are looked at for commands. */
  settings: readonly string[]
  /** The folders closed to a project (`closedFolders`); undefined: that can't be told, so it asks before each look. */
  closed: readonly string[] | undefined
  userHome?: string
}

/** What the raw feed and the log say of such a call. */
export const NO_CARD = {
  file: 'Not asked: on Auto, a project makes and changes files in its own folder.',
  folder: 'Not asked: on Auto, a project makes folders in its own folder.',
  reads: 'Not asked: it only looks at files.',
  talos: 'Not asked: it only reads from Talos.',
} as const

/**
 * The mode Main runs in now, by the record its host keeps. The record outlives a host that crashed, so it counts only while the process it
 * names is the host's child. None: Main is stopped, or runs in a window of its own.
 */
export function mainModeNow(talosHome: string): string | undefined {
  const mode = readMainLive(talosHome)?.mode
  return mode !== undefined && hostedMainPids(talosHome, ppidViaPs).length > 0 ? mode : undefined
}

/**
 * The settings files that can hold ask rules for a session: its own, the owner's, an administrator's, and those of the folder it runs in and
 * of that folder's repository, which Claude Code loads too. Where that can't be told, a text that can't be read: a card.
 */
export function askRuleSettings(own: string | undefined, folder: string, managed = managedSettingsDir()): string[] {
  const found = sessionSettingsFolders(folder, folder)
  return [
    ...(own === undefined ? [] : [own.trimStart().startsWith('{') ? own : resolve(folder, own)]),
    join(mainClaudeDir(process.env as Record<string, string>, homedir()), 'settings.json'),
    join(managed, 'managed-settings.json'),
    ...dropIns(join(managed, 'managed-settings.d')),
    ...('folders' in found ? found.folders.flatMap((f) => projectSettingsFiles(f.folder)) : ['{']),
  ]
}

const within = (path: string, folder: string): boolean => `${path}/`.startsWith(`${folder}/`)
/** The same without letter case, as most Macs read a path. */
const withinAnyCase = (path: string, folder: string): boolean =>
  within(path.normalize('NFC').toLowerCase(), folder.normalize('NFC').toLowerCase())

/**
 * The folders a project looks into only with a card: the agent's (as Main's start wrote it down), unless the project may open it, and those of
 * all other threads, archived ones too. Not one that is the whole home folder or around it. Undefined: that can't be told.
 */
export function closedFolders(talosHome: string, opensAgent: boolean, home = homedir()): string[] | undefined {
  const agent = readProjectCheck(talosHome, MAIN_ASK_KEY)?.folders.find((f) => f.agent_folder)?.folder
  if (agent === undefined) return undefined
  try {
    const { threads } = JSON.parse(readFileSync(join(talosHome, 'config.json'), 'utf8')) as {
      threads: ({ session_opts?: { cwd?: unknown } | null } | null)[]
    }
    const own = threads
      .map((t) => t?.session_opts?.cwd)
      .filter((d) => typeof d === 'string' && isAbsolute(d)) as string[]
    const real = (d: string) => landsAt(d) ?? d
    const others = own.filter((d) => !withinAnyCase(real(home), real(d)) && !(opensAgent && real(d) === real(agent)))
    return [...(opensAgent ? [] : [agent]), ...others]
  } catch {
    return undefined
  }
}

/** The files of an administrator's settings folder; one that can't be listed stands for itself, and can't be read either. */
function dropIns(dir: string): string[] {
  try {
    return readdirSync(dir).flatMap((n) => (n.endsWith('.json') ? [join(dir, n)] : []))
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? [] : [dir]
  }
}

/**
 * Whether the mode alone made Claude Code ask. It then offers a rule or a wider mode (`suggestions`), which it never does for a call that an
 * ask rule of the owner's or a hook stopped. `decisionReasonType` is not in the SDK's types.
 */
function onlyTheMode(o: Options, outsideIsFine: boolean): boolean {
  const type = (o as { decisionReasonType?: unknown }).decisionReasonType
  const outside = type === 'workingDir' && outsideIsFine
  return (
    (o.suggestions?.length ?? 0) > 0 &&
    o.defaultToNo !== true &&
    o.suppressAlwaysAllowRule !== true &&
    o.matchedAskRule === undefined &&
    (type === undefined || type === 'subcommandResults' || outside) &&
    (o.decisionReason === undefined || outside)
  )
}

/**
 * Claude Code does not look at an ask rule for a file tool when a command reaches the same file, and what it says of one it did follow is not
 * promised (`onlyTheMode`). Any such rule, or a file that can't be read: a card.
 */
function fileRuleAsks(files: readonly string[], tools: RegExp): boolean {
  return files.some((f) => {
    if (f.trimStart().startsWith('{')) return askRulesOf(f, tools)
    if (!existsSync(f)) return false
    try {
      return askRulesOf(readFileSync(f, 'utf8'), tools)
    } catch {
      return true
    }
  })
}
function askRulesOf(text: string, tools: RegExp): boolean {
  if (text.trim() === '') return false // an empty file is no settings
  let ask: unknown
  try {
    ask = (JSON.parse(text) as { permissions?: { ask?: unknown } } | null)?.permissions?.ask
  } catch {
    return true
  }
  return ask !== undefined && (!Array.isArray(ask) || ask.some((r) => typeof r !== 'string' || tools.test(r)))
}

const only = (input: Input, keys: readonly string[]): boolean => Object.keys(input).every((k) => keys.includes(k))
const text = (v: unknown): v is string => typeof v === 'string'
const COMMAND_KEYS = ['command', 'description', 'timeout', 'run_in_background']

/** The parts of `path` below `root`, both as they really lie; null when it is not in there or that can't be told. Letter case counts. */
function below(path: string, root: string): string[] | null {
  const at = landsAt(path)
  const top = landsAt(root)
  if (at === undefined || top === undefined || top === '/') return null
  return at === top ? [] : at.startsWith(`${top}/`) ? at.slice(top.length + 1).split('/') : null
}

// ---- 1. files and folders of a project ------------------------------------------------------------------------------------------------

/** What a tool, a build or an installer takes up by its name, and files that open or set something. The findings (seen.ts) name the others. */
const TAKEN_UP =
  /^(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|deno\.jsonc?|composer\.json|(?:gnu)?makefile|justfile|dockerfile.*|containerfile|(?:docker-)?compose.*\.ya?ml|procfile|brewfile|podfile|rakefile|gemfile|guardfile|vagrantfile|jenkinsfile|(?:gulp|grunt)file\..+|(?:conftest|setup|noxfile|fabfile|sitecustomize|usercustomize)\.py|(?:setup|tox)\.(?:cfg|ini)|pyproject\.toml|cargo\.toml|build\.(?:rs|gradle|gradle\.kts|xml)|settings\.gradle.*|pom\.xml|cmakelists\.txt|.+\.config\.[cm]?[jt]s|pnpm-(?:workspace|lock)\.ya?ml|package\.resolved|package(?:@swift-.+)?\.swift|go\.(?:mod|sum)|requirements.*\.txt|pipfile|fastfile|taskfile.*\.ya?ml|(?:bunfig|mise.*)\.toml|gemini\.md|.+\.(?:lockb?|nix|pbxproj|code-workspace|shortcut|pth|mobileconfig|webloc|inetloc|fileloc|url|plist|mk))$/i
/** Folders of programs that others wrote, and of what runs by itself. */
const PROGRAM_FOLDER = /^(?:node_modules|site-packages|dist-packages|hooks)$/i
/** `hooks/useRota.ts` is a part of a screen. */
const SCREEN_PART = /^use[A-Z]\w*\.[jt]sx?$/

/** A name of the project that Talos lets through: nothing hidden, nothing a tool takes up by itself, and no odd letters. */
const plainName = (parts: readonly string[]): boolean =>
  parts.length > 0 &&
  parts.every((p) => ordinaryText(p, 200) && !p.startsWith('.')) &&
  !parts
    .slice(0, -1)
    .some((p) => PROGRAM_FOLDER.test(p) && !(p === 'hooks' && SCREEN_PART.test(parts.at(-1) as string))) &&
  !TAKEN_UP.test(parts.at(-1) as string)

const FILE_KEYS: Readonly<Record<string, readonly string[]>> = {
  Write: ['file_path', 'content'],
  Edit: ['file_path', 'old_string', 'new_string', 'replace_all'],
  NotebookEdit: ['notebook_path', 'cell_id', 'new_source', 'cell_type', 'edit_mode'],
}
/** Ask rules for the tools that change files. */
const CHANGES = /^(?:Edit|MultiEdit|NotebookEdit|Write)\b/
const READ_MAX = 5_000_000

/** Whether the file that is there is an ordinary one, and the call leaves something in it. */
function changesPlainly(c: NoCardCall, path: string): boolean {
  const now = lstatSync(path, { throwIfNoEntry: false })
  if (now === undefined) return true
  // a second name of a file somewhere else; one that runs
  if (!now.isFile() || now.nlink !== 1 || (now.mode & 0o111) !== 0 || now.size > READ_MAX) return false
  if (now.size === 0) return true
  const was = readFileSync(path, 'utf8')
  if (/^\ufeff?#!/.test(was)) return false
  // emptied is deleted
  if (c.tool === 'Write') return (c.input.content as string).trim() !== ''
  if (c.tool === 'NotebookEdit') return c.input.edit_mode !== 'delete'
  const { old_string: old, new_string: to } = c.input as { old_string: string; new_string: string }
  return to.trim() !== '' || (old !== '' && was.split(old).join('').trim() !== '')
}

function ownFile(c: NoCardCall): boolean {
  const keys = Object.hasOwn(FILE_KEYS, c.tool) ? (FILE_KEYS[c.tool] as readonly string[]) : undefined
  const path = c.input[c.tool === 'NotebookEdit' ? 'notebook_path' : 'file_path']
  if (!keys || !only(c.input, keys) || !text(path) || !isAbsolute(path) || path !== resolve(path)) return false
  if (c.tool === 'Write' && !text(c.input.content)) return false
  if (c.tool === 'Edit' && !(text(c.input.old_string) && text(c.input.new_string))) return false
  const real = landsAt(path)
  const parts = below(path, c.folder)
  if (real === undefined || !parts || !plainName(parts) || !plainName([path.split('/').at(-1) as string])) return false
  return changesPlainly(c, real) && seenHere(c).length === 0 && !fileRuleAsks(c.settings, CHANGES)
}

/** Everything Talos sees in the call: the same findings its card would have. */
const seenHere = (c: NoCardCall): string[] => seen(c).finds
const seen = (c: NoCardCall) =>
  seenIn(
    c.tool,
    c.input,
    c.at,
    { home: c.talosHome, userHome: c.userHome ?? homedir(), claudeConfigDir: undefined },
    c.thread,
  )

/** `mkdir` of plain folders inside the project, and nothing beside it. */
function ownFolder(c: NoCardCall): boolean {
  const { command } = c.input
  if (!only(c.input, COMMAND_KEYS) || !text(command) || c.input.run_in_background === true) return false
  const all = programs(command, c.at, c.userHome ?? homedir())
  const names = all.flatMap(({ words }) => words.slice(1).filter((w) => w !== '-p'))
  if (names.length === 0 || !all.every(({ words }) => words[0] === 'mkdir')) return false
  const plain = names.every((n) => {
    if (n.startsWith('-') || /[*?[\]~]/.test(n) || n.split('/').includes('..')) return false
    const parts = below(resolve(c.at, n), c.folder)
    return parts !== null && parts.length > 0 && parts.every((p) => ordinaryText(p, 200) && !p.startsWith('.'))
  })
  return plain && seenHere(c).every((f) => f === 'changes files') && !fileRuleAsks(c.settings, CHANGES)
}

// ---- 2. calls that only look ------------------------------------------------------------------------------------------------------------

/** Talos's own tools that only read the owner's threads, notes, schedules or settings. A project has these under rules of its own: it asks. */
const TALOS_READS: ReadonlySet<string> = new Set(
  ['list_threads', 'read_thread', 'memory_note_read', 'schedules_list', 'settings_read'].map(
    (t) => `mcp__talos-app__${t}`,
  ),
)

/**
 * Whether a look there is into a folder closed to this project. Of two folders, one in the other, the inner one counts. `through`: the look
 * goes on into the folders below.
 */
function shut(c: NoCardCall, path: string, through = false): boolean {
  if (!c.project) return false
  const at = landsAt(path)
  const own = landsAt(c.folder)
  if (c.closed === undefined || at === undefined || own === undefined) return true
  return c.closed.some((d) => {
    const there = landsAt(d)
    if (there === undefined) return true
    if (withinAnyCase(at, there)) return !(within(at, own) && withinAnyCase(own, there))
    return through && withinAnyCase(there, at)
  })
}

/** A place in the owner's home or the session's folder whose name is nobody's secret, as written and where it leads. */
function plainToRead(c: NoCardCall, path: string): boolean {
  const home = c.userHome ?? homedir()
  const closed = [c.talosHome, mainClaudeDir(process.env as Record<string, string>, home)]
  if (closed.some((d) => below(path, d) !== null) || shut(c, path)) return false
  const parts = below(path, c.folder) ?? below(path, home)
  if (!parts) return false
  const written = [c.folder, home].find((d) => path === d || path.startsWith(`${d}/`))
  return (
    parts.every((p) => ordinaryText(p, 200)) &&
    plainPlace(parts.join('/')) &&
    plainPlace(written === undefined ? path : path.slice(written.length + 1))
  )
}

function looksWithTool(c: NoCardCall): boolean {
  const { file_path: file, path, pattern } = c.input
  if (c.tool === 'Read')
    return (
      only(c.input, ['file_path', 'offset', 'limit', 'pages']) &&
      text(file) &&
      isAbsolute(file) &&
      file === resolve(file) &&
      ((plainToRead(c, file) && seenHere(c).length === 0) ||
        (c.inbox !== undefined && inOwnInbox(c.inbox, c.thread, file)))
    )
  const where = path ?? c.at
  if (!text(where) || !isAbsolute(where) || !text(pattern) || !plainToRead(c, where) || seenHere(c).length > 0)
    return false
  // names only, and not through the whole home folder
  if (c.tool === 'Glob')
    return (
      only(c.input, ['pattern', 'path']) &&
      /^[\w*? .-][\w*? ./-]*$/.test(pattern) &&
      !pattern.split('/').includes('..') &&
      plainPlace(pattern) &&
      !wideFolder(where, c.userHome ?? homedir()) &&
      !shut(c, where, true)
    )
  // the text of one file: a search through a folder may bring up a secret that lies in it
  return (
    only(c.input, ['pattern', 'path', 'output_mode', '-n', '-i', '-A', '-B', '-C', 'head_limit']) && isPlainFile(where)
  )
}
const isPlainFile = (path: string): boolean => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** Programs whose words are no places. */
const NO_PLACES = /^(?:echo|date|whoami|pwd|which|tr|awk|cut)$/
/** Whether every place a command names, and every folder it goes to, is one that may be read. */
function placesPlain(c: NoCardCall, command: string): boolean {
  const home = c.userHome ?? homedir()
  return programs(command, c.at, home, true).every(({ words: [name = '', ...args], cwd }) => {
    const through =
      /^(?:find|du|git)$/.test(name) || args.some((a) => (name === 'grep' ? /^-(?:-rec|\w*[rR])/ : /^-\w*R/).test(a))
    if (cwd === undefined || !plainToRead(c, cwd) || shut(c, cwd, through)) return false
    return args.every((w) => {
      if (w.startsWith('-') || NO_PLACES.test(name)) return true
      const raw = w === '~' || w.startsWith('~/') ? `${home}${w.slice(1)}` : isAbsolute(w) ? w : `${cwd}/${w}`
      // what a pattern brings is looked at by name (`plain_names`); here only the folder it is in
      const fixed = raw.search(/[*?[]/)
      const place = fixed < 0 ? raw : dirname(`${raw.slice(0, fixed)}x`)
      // `..` after a link: as the system goes, and as it is written
      return plainToRead(c, place) && plainToRead(c, resolve(place)) && !shut(c, place, through || fixed >= 0)
    })
  })
}

function looksWithCommand(c: NoCardCall): boolean {
  const { command } = c.input
  if (!only(c.input, COMMAND_KEYS) || !text(command) || c.input.run_in_background === true) return false
  const home = c.userHome ?? homedir()
  // most commands end here: nothing is read from the disk
  if (!onlyReads(command, home, true, true)) return false
  const { finds, git_looks, plain_names } = seen(c)
  return (
    finds.length === 0 &&
    onlyReads(command, home, git_looks === true, plain_names === true) &&
    placesPlain(c, command) &&
    !fileRuleAsks(c.settings, /^(?:Read|Grep|Glob)\b/)
  )
}

/** Why this call needs no card, in words for the raw feed; null: it needs one. */
export function noCardReason(c: NoCardCall): string | null {
  // what a helper does, and where, is not known well enough
  if (c.options.agentID !== undefined) return null
  const auto = c.main === 'auto'
  if (!auto && c.main !== 'default') return null
  // Main itself runs in the mode it is on
  if (c.mode !== 'default' && !(auto && c.mode === 'auto')) return null
  try {
    const works = auto && c.mode === 'default' && c.project && landsAt(c.at) === landsAt(c.folder)
    if (works && onlyTheMode(c.options, false)) {
      if (c.tool === 'Bash' ? ownFolder(c) : ownFile(c)) return c.tool === 'Bash' ? NO_CARD.folder : NO_CARD.file
    }
    if (TALOS_READS.has(c.tool)) return !c.project && onlyTheMode(c.options, false) ? NO_CARD.talos : null
    if (!onlyTheMode(c.options, true)) return null
    if (c.tool === 'Bash') return looksWithCommand(c) ? NO_CARD.reads : null
    return /^(?:Read|Glob|Grep)$/.test(c.tool) && looksWithTool(c) ? NO_CARD.reads : null
  } catch {
    return null
  }
}
