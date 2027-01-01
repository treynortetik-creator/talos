// The smaller check every new Mac starts with ("Protect Talos's own settings", own-check.ts): it keeps a session from changing Talos's own
// keys, switches and schedules by itself. It judges the path a call leads to, never a bare file name, so a person's own project may hold a
// signin.json or an install.sh. A pattern guard like rules.ts, whose reading of a command it uses.
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { desktopJsonPath } from '../app-managed.ts'
import { readTextOrNull } from '../fsutil.ts'
import { MCP_SIGNIN_READ_DENIED } from '../mcp-signin-files.ts'
import { kitVendorDir, terminalOnlyNames } from '../talos.ts'
import { KEY_DIRS, KEY_FILES, MCP_ADDED_FILE, OLD_FOLDER, oldFolders, PRIVATE_NAMES } from './key-files.ts'
import { keysReadDecision } from './keys-guard.ts'
import { spellings } from './path-spellings.ts'
import { pipIntoApp } from './pip-guard.ts'
import {
  appSupportDir,
  buildGuardConfig,
  dialogFileAt,
  expandHome,
  GIT_MUTATES,
  type GuardCall,
  type GuardConfig,
  gatedIn,
  HOME_NEVER,
  HOME_READ_ONLY,
  HOME_WRITE_DENIED,
  hardLinkTo,
  haystack,
  MAYBE,
  type Ran,
  real,
  SIGNIN_NEVER,
  sdkPrivateReadRules,
  WORKER_PROOF_DIR,
  WRITE_TOOLS,
  whereEachRuns,
} from './rules.ts'
import { secretStoreRefusal } from './secret-store.ts'
import { commandSelectsChild, copySpec, globMatch, globStem, headOf, targetsOf, WRAPPERS } from './shell-words.ts'
import { disguisesSupervisorStart, FAKE_TTY, LOOSE_GATED, ownWindowRefusal, plainText } from './terminal-words.ts'

/** Commands of the owner's that this check lets through: linking another agent, the devices and the extra lock ask for him by themselves. */
const OPEN = new Set(['peer', 'devices', 'sandbox'])
/** Where the scheduler keeps its jobs, its own program and its marks, under the user's home. */
const SCHEDULER = ['.config/chronos', '.local/share/chronos', '.chronos']

export function buildOwnConfig(a: Parameters<typeof buildGuardConfig>[0]): GuardConfig {
  const userHome = a.userHome ?? homedir()
  const kit = real(a.kitDir ?? kitVendorDir(process.env, userHome))
  const home = real(a.home)
  const denied = [
    kit,
    real(appSupportDir(userHome)),
    real(desktopJsonPath(userHome)),
    real(join(userHome, '.config', 'talos', 'action-rules.yaml')),
    ...SCHEDULER.map((d) => real(join(userHome, d))),
    ...[...HOME_WRITE_DENIED, ...HOME_READ_ONLY].map((f) => join(home, f)),
  ]
  // the checkout is not named: on a Mac set up by the app it lies in the app's own folder, and anywhere else it is a person's work
  return { ...buildGuardConfig(a), scope: 'own', protectedPaths: [kit], writeDenied: [...new Set(denied)] }
}

/** The permission rules beside the hook: full paths and Talos's own commands, never a bare file name. */
export function ownDenyRules(cfg: GuardConfig): string[] {
  const inHome = (f: string) => `Read(/${join(cfg.home, f)})`
  const commands = [
    ...terminalOnlyNames('talos-app'),
    'enroll-own-window',
    'guards',
    'join',
    'folder-drop',
    'own-server',
  ]
  return [
    ...cfg.writeDenied.flatMap((p) => [`Edit(/${p})`, `Edit(/${p}/**)`]),
    ...sdkPrivateReadRules(cfg.home),
    ...[...KEY_FILES, ...SIGNIN_NEVER, ...MCP_SIGNIN_READ_DENIED, MCP_ADDED_FILE].map(inHome),
    ...[...KEY_DIRS, 'secrets'].flatMap((d) => [inHome(d), inHome(`${d}/**`)]),
    ...commands.filter((n) => !OPEN.has(n.split(' ')[0] ?? '')).map((n) => `Bash(talos-app ${n}:*)`),
  ]
}

const INSTEAD =
  "To change a setting or a schedule use Talos's own tools (config_propose, schedule_propose). To pause every schedule the person presses Pause all in Schedules; anything else they do in Settings."
const refuse = (what: string) => ({ deny: `Talos: ${what} ${INSTEAD}` })
const TOUCHES = refuse("this changes Talos's own keys, switches or schedules, which a command or a file edit may not.")
const PRIVATE = refuse("this names one of Talos's own keys or private files.")

const under = (p: string, t: string) => p === t || p.startsWith(t.endsWith('/') ? t : `${t}/`)
const SHELL = /^(?:sh|bash|zsh|dash|ksh)$/
const CODE = /^(?:python[\d.]*|node|ruby|perl|bun|deno|php|lua|osascript)$/
/** Programs shell-words.ts does not count as writers; every word of theirs may be what they write. */
const EDITORS = /^(?:sponge|ditto|ed|ex|vi|vim|nano|emacs)$/
/** Code that names a file and does more than read it. */
const CODE_WRITES =
  /['"][rwax]?[bt]?(?:[wax]|\+)[bt+]*['"]|write|dump\(|unlink|remove|rename|os\.replace\(|\.replace\([^,]*\)|rmtree|rmSync|truncate|copy|chmod|mkdir|delete|system\(|exec/i

/** The words of an interpreter that it may write: never the script it runs, nor a file `json.tool` prints. */
function codeTargets(words: string[]): string[] {
  const args = words.filter((w) => w !== 'run')
  if (args[0] === '-m' && args[1] === 'json.tool') return args.filter((w) => !w.startsWith('-')).slice(2)
  const inline = args.findIndex((w) => /^(?:-\w*[ce]|--eval|-p)$/.test(w))
  if (inline >= 0) return args.slice(inline + 1).filter((w) => !/\s|\(/.test(w) || CODE_WRITES.test(w))
  return args.filter((w) => !w.startsWith('-')).slice(1)
}

/** The program an interpreter is given on its input (a heredoc, a here-string, a pipe); nothing when it runs a script or inline code. */
function fedCode(r: Ran, cmd: string): string | undefined {
  const { i, head } = headOf(r.p.words)
  if (!CODE.test(head)) return undefined
  const args = r.p.words.slice(i + 1).filter((w) => w !== 'run')
  const at = args.findIndex((w) => /^\d*<</.test(w))
  const own = (at < 0 ? args : args.slice(0, at)).filter((_, k, all) => !/^-[lWX]$/.test(all[k - 1] ?? ''))
  if (own.some((w) => /^(?:-\w*[ce]|-[mpvVh]|--(?:eval|version|help))$/.test(w))) return undefined
  if (/^[^-]/.test(own.find((w) => w === '-' || !w.startsWith('-')) ?? '-')) return undefined
  if (at < 0) return cmd.includes('|') ? cmd : undefined
  const op = args[at] as string
  if (op.includes('<<<')) return op.replace(/^\d*<<</, '') || args[at + 1]
  const end = (op.replace(/^\d*<<-?/, '') || (args[at + 1] ?? '')).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const doc = new RegExp(
    `^(.*)<<-?\\s*\\\\?['"]?${end}\\b.*\\n([\\s\\S]*?)(?:\\n\\s*${end}[ \\t]*$|(?![\\s\\S]))`,
    'gm',
  )
  return [...cmd.matchAll(doc)].flatMap((m) => (m[1]?.includes(head) ? [m[2]] : [])).join('\n')
}

/** Code without its plain reads of a file and its printing, so what is left is what it may change. */
const withoutReads = (code: string): string =>
  code
    .replace(/\bopen\((?:[^(),]|\([^()]*\))*\)|\breadFile(?:Sync)?\((?:[^()]|\([^()]*\))*\)/g, ' ')
    .replace(/\bstd(?:out|err)\.write\b/g, ' ')

/** The file names code spells out, a name put together from pieces included. */
function namesIn(code: string, userHome: string): string[] {
  const joined = code.replace(/['"]\s*[,/]\s*['"]/g, '/')
  const names = [code, joined].flatMap((t) => [...t.matchAll(/(['"])([^'"\n]+)\1/g)].map((m) => m[2] as string))
  return names.flatMap((n) => (/^\/?(?:\.config|\.local|\.chronos|Library)\//.test(n) ? [n, join(userHome, n)] : [n]))
}

/** What a session may not do to the schedules by a command, and what the person is asked about first, on the card for any other command. */
const SCHEDULE_CLOSED = /^api (?:apply|config|migrate)$/
const SCHEDULE_ASKS: Record<string, RegExp> = {
  chronos: /^(?:api (?:pause|disable)|(?:disable-once|hold|unhold)\b.*)$/,
  'talos-jobs.py': /^(?:register|unregister|access|allow|harden|enable|disable)\b/,
  'talos-app': /^schedules (?:adopt|on)$/,
}
function scheduleChange(words: string[]): 'closed' | 'ask' | undefined {
  const at = words.findIndex((w) => Object.hasOwn(SCHEDULE_ASKS, basename(w).toLowerCase()))
  const runs = (w: string) => WRAPPERS.has(basename(w)) || SHELL.test(basename(w)) || CODE.test(basename(w))
  if (at < 0 || !words.slice(0, at).every((w) => runs(w) || /^(?:-|\d|\w+=)/.test(w))) return undefined
  const program = basename(words[at] as string).toLowerCase()
  const said = words.slice(at + 1).filter((w) => !w.startsWith('-'))
  const verb = said.slice(0, 2).join(' ')
  if (program === 'chronos' && SCHEDULE_CLOSED.test(verb)) return 'closed'
  return SCHEDULE_ASKS[program]?.test(verb) ? 'ask' : undefined
}
/** A command line without the text it only writes down (`cat <<EOF > notes.md`); what a shell reads that way stays. */
const withoutNotes = (cmd: string): string =>
  cmd.replace(/^(.*)<<-?\s*\\?['"]?(\w+)\b.*\n[\s\S]*?\n\s*\2[ \t]*$/gm, (all, line: string) =>
    /\b(?:sh|bash|zsh|dash|ksh)\b/.test(all.split('\n')[0] ?? '') ? all : line,
  )
function scheduleDecision(cmd: string, cfg: GuardConfig, cwd?: string, depth = 0): 'closed' | 'ask' | undefined {
  if (depth > 4) return undefined
  const found = whereEachRuns(withoutNotes(cmd), cfg, cwd).flatMap((r) => {
    const text = inner(r)
    return [scheduleChange(r.p.words), text === undefined ? undefined : scheduleDecision(text, cfg, cwd, depth + 1)]
  })
  return found.includes('closed') ? 'closed' : found.find((f) => f !== undefined)
}

/** What a simple command may write, as far as its words say; a copy into a folder also as the file it makes there. */
function written(r: Ran): string[] {
  const { i, head } = headOf(r.p.words)
  const args = r.p.words.slice(i + 1)
  if (SHELL.test(head)) return r.p.redirects // what a `-c` runs is read as a command of its own
  if (CODE.test(head) && !(head === 'perl' && args.some((w) => /^-\S*i/.test(w))))
    return [...r.p.redirects, ...codeTargets(args)]
  const out = targetsOf(r.p)
  if (EDITORS.test(head) || (head === 'plutil' && args.some((w) => /^-(?:replace|insert|remove|convert)$/.test(w))))
    out.push(...args.filter((w) => !w.startsWith('-')))
  if (['cp', 'mv', 'ln', 'install', 'rsync', 'ditto'].includes(head)) {
    const { dest, sources } = copySpec(r.p.words, i + 1)
    if (dest !== undefined) out.push(...sources.map((s) => join(dest, s.endsWith('/') ? '*' : basename(s))))
  }
  return out
}

/** The words of a command that runs another one written as text (`bash -c '...'`, `eval ...`). */
function inner(r: Ran): string | undefined {
  const { i, head } = headOf(r.p.words)
  const args = r.p.words.slice(i + 1)
  if (head === 'eval') return args.join(' ')
  const c = SHELL.test(head) ? args.findIndex((w) => /^-\w*c\w*$/.test(w)) : -1
  return c < 0 ? undefined : args[c + 1]
}

function ownBash(cmd: string, cfg: GuardConfig, cwd?: string, depth = 0): { deny: string } | undefined {
  if (depth > 4) return PRIVATE
  if (disguisesSupervisorStart(cmd)) return refuse('run supervise start directly, so Talos can see who asks.')
  const own = ownWindowRefusal(cmd)
  if (own) return { deny: own }
  // the keychain belongs to the person: only Talos's own items, Claude's sign-in and a dump of everything are closed
  if (secretStoreRefusal(cmd) && (/talos|claude code-cred/i.test(plainText(cmd)) || !/\s-[sal]\s/.test(cmd)))
    return PRIVATE
  const plain = plainText(cmd)
  const gated = gatedIn(cmd, 0, OPEN)
  if (gated || (FAKE_TTY.test(plain) && LOOSE_GATED.test(plain)))
    return refuse(`\`talos-app ${gated ?? '...'}\` is for the person or the Talos app, never for a session.`)

  const old = oldFolders(cfg.home)
  const never = [...HOME_NEVER, ...PRIVATE_NAMES, ...old, WORKER_PROOF_DIR, 'sdk-host'].flatMap((n) =>
    spellings(join(cfg.home, n)),
  )
  const denied = cfg.writeDenied.flatMap(spellings)
  const homes = spellings(cfg.home)
  // a half-written file is `<name>.<id>.tmp`; `workers.json` beside the folder `workers` may be read
  const dotted = (t: string) => !t.endsWith(`/${WORKER_PROOF_DIR}`)
  const { hay } = haystack(cmd, cfg.userHome, cfg.home)
  const says = (text: string, p: string) => {
    for (let at = text.indexOf(p); at >= 0; at = text.indexOf(p, at + 1)) {
      const next = text[at + p.length] ?? ''
      if (!/[\w.-]/.test(next) || (next === '.' && dotted(p))) return true
    }
    return false
  }
  if (never.some((n) => says(hay, n))) return PRIVATE

  const ran = whereEachRuns(cmd, cfg, cwd)
  for (const r of ran) {
    const text = inner(r)
    if (text !== undefined) {
      const d = ownBash(text, cfg, typeof r.at === 'string' ? r.at : cwd, depth + 1)
      if (d) return d
    }
    /** Where a word may lead, resolved in the folder the command runs in. */
    const known = new Map<string, string[]>()
    const at = (w: string): string[] => {
      const have = known.get(w) ?? find(w)
      known.set(w, have)
      return have
    }
    const find = (w: string): string[] => {
      if (w.startsWith('/')) return [real(w).toLowerCase()]
      if (typeof r.at === 'string') return [real(resolve(r.at, w)).toLowerCase()]
      return r.at === MAYBE ? [cfg.home, dirname(cfg.home)].map((d) => real(resolve(d, w)).toLowerCase()) : []
    }
    /** Whether a word leads to one of `list`, a pattern in it included (`bridge.*`). */
    const leads = (w: string, list: string[]): boolean => {
      const stem = globStem(w)
      if (stem === undefined)
        return at(w).some((p) => list.some((t) => under(p, t) || (p.startsWith(`${t}.`) && dotted(t))))
      const cut = stem.lastIndexOf('/') + 1
      const last = w.slice(cut)
      return at(stem.slice(0, cut) || '.').some((d) =>
        list.some(
          (t) =>
            under(d, t) ||
            (t.startsWith(`${d}/`) &&
              globMatch(last.split('/')[0] ?? '', t.slice(d.length + 1).split('/')[0] ?? '') &&
              (last.includes('/') || dirname(t) === d)),
        ),
      )
    }
    if (typeof r.at === 'string' && never.some((n) => under((r.at as string).toLowerCase(), n))) return PRIVATE
    if (commandSelectsChild(r.p, at, never)) return PRIVATE
    const words = [...r.p.words.slice(1), ...r.p.redirects].flatMap((w) => [w, ...w.split(/[=<>:,]+/)]).filter(Boolean)
    if (words.some((w) => !w.startsWith('-') && leads(w, never))) return PRIVATE

    const fed = fedCode(r, expandHome(cmd, cfg.userHome, cfg.home))
    if (fed !== undefined) {
      if (namesIn(fed, cfg.userHome).some((n) => leads(n, never))) return PRIVATE
      const left = withoutReads(fed)
      const named =
        denied.some((d) => says(left.toLowerCase(), d)) ||
        [...namesIn(left, cfg.userHome), ...words].some((n) => !n.startsWith('-') && leads(n, denied))
      if (named && CODE_WRITES.test(left)) return TOUCHES
    }

    const targets = written(r)
    const { i, head } = headOf(r.p.words)
    if (targets.some((t) => leads(t, denied) || (/[\s(]/.test(t) && denied.some((d) => says(t.toLowerCase(), d)))))
      return TOUCHES
    if (commandSelectsChild(r.p, at, denied) && targets.length > 0) return TOUCHES
    // what `mv` moves, not the folder it moves into: that one stays
    const whole = head === 'mv' ? copySpec(r.p.words, i + 1).sources : targets
    const places = whole.filter((t) => !/[*?[{]/.test(t)).flatMap(at)
    // a folder that holds Talos's own, moved or removed whole; unpacked or swept only where that folder is Talos's own home
    if (['rm', 'rmdir', 'mv'].includes(head) && places.some((p) => p !== '/' && denied.some((d) => under(d, p))))
      return TOUCHES
    const recursive = r.p.words.slice(i + 1).some((w) => /^-\w*[rRa]\w*$|^--(?:archive|recursive)$/.test(w))
    if ((['tar', 'unzip', 'find', 'curl', 'wget'].includes(head) || recursive) && places.some((p) => homes.includes(p)))
      return TOUCHES
    if (GIT_MUTATES.test(r.p.words.join(' ')) && [...words, '.'].some((w) => leads(w, denied))) return TOUCHES
    const files = cfg.writeDenied
    if (
      targets.some((t) => at(t).length > 0 && hardLinkTo(t.startsWith('/') ? t : resolve(String(cwd ?? '/'), t), files))
    )
      return TOUCHES
  }
  // a redirect the words hide (inside `"$(...)"`): every `>` in the text
  for (const m of expandHome(cmd, cfg.userHome, cfg.home).matchAll(/>>?\|?\s*["']?(\/[^"'\n;|&<>()`]+)/g)) {
    const t = (m[1] as string).toLowerCase()
    if (denied.some((d) => t === d || t.startsWith(`${d}/`) || t.startsWith(`${d} `))) return TOUCHES
  }
  return undefined
}

/** Whether a session changes the settings that hold its own folder's checks: let through, and said. */
export const OWN_FOLDER_LINE = 'Your agent changed the settings file of its own folder, which holds some of its checks.'
function changesOwnFolder(call: GuardCall, cfg: GuardConfig): boolean {
  if (!call.cwd) return false
  const files = ['settings.json', 'settings.local.json']
    .map((f) => real(join(call.cwd as string, '.claude', f)))
    .filter((f) => readTextOrNull(f)?.includes('pre-tool-guard.py'))
  if (files.length === 0) return false
  const input = (call.tool_input ?? {}) as Record<string, unknown>
  if (typeof input.file_path === 'string') return files.includes(real(resolve(call.cwd, input.file_path)))
  if (typeof input.command !== 'string') return false
  return whereEachRuns(input.command, cfg, call.cwd).some((r) =>
    typeof r.at === 'string' ? written(r).some((t) => files.includes(real(resolve(r.at as string, t)))) : false,
  )
}

/** What the person reads when a command wants to change the schedules. */
export const SCHEDULE_ASK = 'Your agent wants to change your schedules'
type OwnDecision = { deny: string } | { ask: string } | { say: string } | undefined
/** The one decision of the smaller check: a refusal, a question to the person, a line in the agent's window, or nothing. */
export function ownDecision(call: GuardCall, cfg: GuardConfig): OwnDecision {
  const input = (call.tool_input ?? {}) as Record<string, unknown>
  const say = () => (changesOwnFolder(call, cfg) ? { say: OWN_FOLDER_LINE } : undefined)
  if ((WRITE_TOOLS as readonly string[]).includes(call.tool_name)) {
    const file = input.file_path ?? input.notebook_path
    if (typeof file !== 'string') return undefined // not a call Claude Code would run either
    const full = resolve(call.cwd ?? '/', file.startsWith('~') ? join(cfg.userHome, file.slice(1)) : file)
    const abs = real(full).toLowerCase()
    const hit =
      cfg.writeDenied.some((t) => spellings(t).some((s) => under(abs, s))) ||
      spellings(join(cfg.home, OLD_FOLDER)).some((s) => abs.startsWith(s)) ||
      dialogFileAt(abs, cfg.home) ||
      hardLinkTo(full, cfg.writeDenied)
    return hit ? TOUCHES : say()
  }
  if (call.tool_name === 'Read' || call.tool_name === 'Grep') return keysReadDecision(call, cfg, real)
  if (call.tool_name !== 'Bash' || typeof input.command !== 'string') return undefined
  const no = pipIntoApp(input.command, cfg.home, process.env, call.cwd) ?? ownBash(input.command, cfg, call.cwd)
  if (no) return no
  const schedule = scheduleDecision(input.command, cfg, call.cwd)
  return schedule === 'closed' ? TOUCHES : schedule === 'ask' ? { ask: SCHEDULE_ASK } : say()
}
