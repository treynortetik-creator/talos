// Hooks in an agent folder's .claude/settings.json and .claude/settings.local.json that cannot run any more. The app starts claude with
// no --setting-sources, so both files load. A guard hook of an old install (guards/install.ts hookCommand) that points at a gone bun or
// clone prints a fixed deny and stops EVERY Bash, Write and Edit with a "restarting" that never comes.
//
// A hook is REMOVED (`removable: true`) only when its WHOLE command is exactly one Talos wrote, never because part of it looks like one:
//   - the guard hook, in any form `hookCommand` has ever written (GUARD_FORMS, from its git history: each is rebuilt from the paths inside
//     the command and must give the command back byte for byte), when its bun, cli.ts or bunfig.toml is gone;
//   - a kit hook, when the command is exactly a string the kit's settings template has written for a script under hooks/
//     (kit-hook-commands.ts holds the SHA-256 of each: the template's current text and every earlier version), and that script is gone.
// A hook of the owner's that runs a program that is gone (with no existence test of its own) is LISTED with `removable: false` and a note,
// and never removed. Anything else (a path in an output or a test, a path that exists) is not listed at all. A settings file that leads
// into the Claude config folder or the Talos home, through a link on the file or on any folder above it, is never written: its hooks are
// listed `removable: false`. A write resolves the file once, checks the real path, opens it with O_NOFOLLOW and writes through the open
// descriptor (safe-settings.ts), so a link flipped meanwhile cannot move it.
// `adopt --dry-run` and `repair-agent-folder` list them; the repair removes the removable ones, keeping a .bak of each file it changes.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { BUN_VARS_OFF, GUARD_HOOK_GONE_JSON } from './guards/install.ts'
import { KIT_HOOK_COMMAND_HASHES } from './kit-hook-commands.ts'
import { BUN_CACHE_OFF, mcpProtectedRoots } from './mcp-config.ts'
import { backupChecked, checkPath, closeChecked, isProblem, openChecked, writeThrough } from './safe-settings.ts'

export const SETTINGS_FILES = ['.claude/settings.json', '.claude/settings.local.json'] as const
const QUOTED = '"((?:[^"\\\\]|\\\\.)*)"'
const KIT_SCRIPT = /hooks\/([A-Za-z0-9_.-]+\.(?:py|sh))/
const KIT_COMMAND_HASHES = new Set(KIT_HOOK_COMMAND_HASHES)
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const INTERPRETERS = /^(?:python[\d.]*|bash|sh|zsh|node|bun|deno|ruby|perl)$/

/**
 * Every form `hookCommand` (guards/install.ts) has written, from its git history, as a builder over the quoted paths. `files` are the
 * paths whose absence makes the hook stop (the bun and cli.ts always; bunfig.toml from the form that passes it). The deny text printed at
 * the end has not changed in any of them.
 *   b549c9851 (11-14)  the bare command, no fallback
 *   6e013ee61 (11-14)  [ -x bun ] && [ -f cli ] && exec ... || printf <deny>
 *   8955b282e (11-14)  + [ -f bun ]
 *   9578781fb (11-27)  + BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
 *   9aaf8a68f (11-27)  + [ -f bunfig ], --no-env-file --config=
 *   5c7a36bc3 (11-27)  + unset BUN_OPTIONS
 *   0.1.62    (12-26)  every BUN_ variable unset (today's)
 */
type Quoted = { b: string; cli: string; conf: string; rules: string; sha: string }
const deny = `printf '%s\\n' '${GUARD_HOOK_GONE_JSON}'`
const cache = `${BUN_CACHE_OFF.name}=${BUN_CACHE_OFF.value}`
export const GUARD_FORMS: { name: string; usesConf: boolean; build: (q: Quoted) => string }[] = [
  { name: 'b549c9851', usesConf: false, build: (q) => `${q.b} ${q.cli} guard-hook --config ${q.rules} --sha ${q.sha}` },
  {
    name: '6e013ee61',
    usesConf: false,
    build: (q) =>
      `[ -x ${q.b} ] && [ -f ${q.cli} ] && exec ${q.b} ${q.cli} guard-hook --config ${q.rules} --sha ${q.sha} || ${deny}`,
  },
  {
    name: '8955b282e',
    usesConf: false,
    build: (q) =>
      `[ -f ${q.b} ] && [ -x ${q.b} ] && [ -f ${q.cli} ] && exec ${q.b} ${q.cli} guard-hook --config ${q.rules} --sha ${q.sha} || ${deny}`,
  },
  {
    name: '9578781fb',
    usesConf: false,
    build: (q) =>
      `[ -f ${q.b} ] && [ -x ${q.b} ] && [ -f ${q.cli} ] && ${cache} exec ${q.b} ${q.cli} guard-hook --config ${q.rules} --sha ${q.sha} || ${deny}`,
  },
  {
    name: '9aaf8a68f',
    usesConf: true,
    build: (q) =>
      `[ -f ${q.b} ] && [ -x ${q.b} ] && [ -f ${q.cli} ] && [ -f ${q.conf} ] && ${cache} exec ${q.b} --no-env-file --config=${q.conf} ${q.cli} guard-hook --config ${q.rules} --sha ${q.sha} || ${deny}`,
  },
  {
    name: '5c7a36bc3',
    usesConf: true,
    build: (q) =>
      `[ -f ${q.b} ] && [ -x ${q.b} ] && [ -f ${q.cli} ] && [ -f ${q.conf} ] && unset BUN_OPTIONS && ${cache} exec ${q.b} --no-env-file --config=${q.conf} ${q.cli} guard-hook --config ${q.rules} --sha ${q.sha} || ${deny}`,
  },
  {
    name: '0.1.62',
    usesConf: true,
    build: (q) =>
      `[ -f ${q.b} ] && [ -x ${q.b} ] && [ -f ${q.cli} ] && [ -f ${q.conf} ] && ${BUN_VARS_OFF} && ${cache} exec ${q.b} --no-env-file --config=${q.conf} ${q.cli} guard-hook --config ${q.rules} --sha ${q.sha} || ${deny}`,
  },
]

export type StaleHook = { file: string; event: string; command: string; removable: boolean; note: string }
type Problem = { removable: boolean; note: string }

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The absolute path a command RUNS (its first word, or the script after an interpreter), when that is all it does without a test. */
function runsPath(command: string): string | undefined {
  const words = command.trim().split(/\s+/)
  let i = 0
  while (words[i] && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i] as string)) i++
  if (words[i] === 'exec') i++
  const first = words[i]
  if (!first) return undefined
  if (first.startsWith('/')) {
    if (!INTERPRETERS.test(basename(first))) return first
    const arg = words.slice(i + 1).find((w) => !w.startsWith('-'))
    return arg?.startsWith('/') ? arg : first
  }
  if (INTERPRETERS.test(first)) {
    const arg = words.slice(i + 1).find((w) => !w.startsWith('-'))
    return arg?.startsWith('/') ? arg : undefined
  }
  return undefined
}

/** The paths inside a command that has one of the guard forms, when it is exactly that form: bun, cli.ts, its checkout, and the files whose absence stops it. */
export function guardHookInfo(command: string): { checkout: string; files: string[] } | undefined {
  const rulesQ = new RegExp(` guard-hook --config ${QUOTED} --sha ([0-9a-f]+)(?: \\|\\||$)`).exec(command)
  const first = new RegExp(QUOTED).exec(command)
  if (!rulesQ || !first) return undefined
  try {
    const tail = '/apps/bridge/src/cli.ts'
    const bun = JSON.parse(`"${first[1]}"`) as string
    const rules = JSON.parse(`"${rulesQ[1]}"`) as string
    const sha = rulesQ[2] as string
    const cliQ = [...command.matchAll(new RegExp(QUOTED, 'g'))].map((m) => m[1] as string).find((x) => x.endsWith(tail))
    if (!bun || !rules || !cliQ) return undefined
    const cli = JSON.parse(`"${cliQ}"`) as string
    const checkout = cli.slice(0, -tail.length)
    const conf = join(checkout, 'apps', 'bridge', 'bunfig.toml')
    const q = {
      b: JSON.stringify(bun),
      cli: JSON.stringify(cli),
      conf: JSON.stringify(conf),
      rules: JSON.stringify(rules),
      sha,
    }
    const form = GUARD_FORMS.find((f) => f.build(q) === command)
    if (!form) return undefined
    return { checkout, files: form.usesConf ? [bun, cli, conf] : [bun, cli] }
  } catch {
    return undefined
  }
}

/** The files of an exact guard hook command that are gone: undefined (not one of the forms), null (all there) or the first gone path. */
function guardHookGone(command: string): string | null | undefined {
  const info = guardHookInfo(command)
  return info ? (info.files.find((p) => !existsSync(p)) ?? null) : undefined
}

/** True for a command Talos wrote exactly: a guard hook of any form, or a kit hook of the template's. */
export function isTalosCommand(command: string): boolean {
  return guardHookInfo(command) !== undefined || KIT_COMMAND_HASHES.has(sha256(command))
}

/**
 * A hook command for printing. A command Talos wrote exactly (the whole string is a guard hook of one of its forms, or a kit hook of the template's:
 * no prefix match, nothing normalised) is shown in full, so the plan says which one goes. Any other is shown as its program's name and
 * "(arguments hidden)", or as "a command (hidden)" when that name cannot be told safely: free-form text cannot be cleaned of secrets, so none is printed.
 */
export function redactCommand(command: string): string {
  if (isTalosCommand(command)) return command
  // no parsing: the first whitespace-separated word, shown only if the WHOLE word is a plain path (so a quote, a `=` or a `$` anywhere in it hides it)
  const name = shownName(command.trim().split(/\s+/)[0] ?? '')
  return name ? `${name} (arguments hidden)` : 'a command (hidden)'
}

/** The last part of a path, only if the whole word is a plain path (letters, digits, `_ . / -`, no `=`); else undefined. */
export function shownName(word: string): string | undefined {
  if (!/^[A-Za-z0-9_./-]+$/.test(word)) return undefined
  const last = word.slice(word.lastIndexOf('/') + 1)
  return last || undefined
}

/** What is wrong with this hook command, and whether Talos wrote it exactly (so it may be removed), or undefined when nothing is. */
export function hookProblem(command: string, agentDir: string): Problem | undefined {
  const guard = guardHookGone(command)
  if (guard !== undefined)
    return guard === null
      ? undefined
      : { removable: true, note: `the guard hook of an older install: ${guard} is gone, so it stops every command` }
  if (KIT_COMMAND_HASHES.has(sha256(command))) {
    const name = KIT_SCRIPT.exec(command)?.[1] as string
    return existsSync(join(agentDir, 'hooks', name))
      ? undefined
      : { removable: true, note: `a kit hook whose script (hooks/${name}) is gone` }
  }
  // a hook of the owner's that runs a program that is gone, with no test of its own: broken, but not Talos's, so left alone
  const runs = runsPath(command)
  if (
    runs &&
    !existsSync(runs) &&
    !new RegExp(`(?:\\[|test)\\s+-[a-z]\\s+"?${escapeRe(runs)}|command -v`).test(command)
  )
    return {
      removable: false,
      note: `it runs ${shownName(runs) ?? 'a program'}, which is gone; it is not a Talos hook, so it is left as it is`,
    }
  return undefined
}

type Settings = { hooks?: Record<string, { hooks?: { command?: unknown }[] }[]> }

function parseSettings(text: string): Settings | undefined {
  try {
    const j = JSON.parse(text) as unknown
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Settings) : undefined
  } catch {
    return undefined
  }
}

function readSettings(path: string): Settings | undefined {
  try {
    if (!statSync(path).isFile()) return undefined
    return parseSettings(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * Why `path` (an existing settings file) must not be written, or undefined: the plan's answer. The real path is resolved once, through
 * every link on the file and on each folder above it, and may not be inside the Claude config folders or the Talos home. (The write
 * itself resolves again, opens and compares: safe-settings.ts.)
 */
export function settingsWriteProblem(path: string, talosHome?: string): string | undefined {
  return checkPath(path, mcpProtectedRoots(talosHome))
}

/** The hooks of both settings files that cannot run, in file and event order. A file that is missing or not JSON is skipped. */
export function staleHooks(agentDir: string, talosHome?: string): StaleHook[] {
  const out: StaleHook[] = []
  for (const file of SETTINGS_FILES) {
    const s = readSettings(join(agentDir, file))
    if (!s) continue
    // a file that is never written (it leads into the Claude config folder or the Talos home): its hooks are listed, not removable
    const linkNote = (settingsWriteProblem(join(agentDir, file), talosHome) ?? '').replace(
      /; nothing was changed\.$/,
      '',
    )
    for (const [event, groups] of Object.entries(s.hooks ?? {}))
      for (const g of Array.isArray(groups) ? groups : [])
        for (const h of Array.isArray(g?.hooks) ? g.hooks : []) {
          const p = typeof h?.command === 'string' ? hookProblem(h.command, agentDir) : undefined
          if (p && typeof h?.command === 'string')
            out.push({
              file,
              event,
              command: h.command,
              removable: p.removable && !linkNote,
              note: linkNote ? `${p.note}. It is left as it is: ${linkNote}` : p.note,
            })
        }
  }
  return out
}

/**
 * Removes the REMOVABLE hooks among `stale` (nothing else). Each file is resolved once, checked, opened with O_NOFOLLOW and compared by
 * device and inode; what was read through that descriptor is kept as <file>.bak-<time>-<pid> beside the file, and the new content is
 * written through the same descriptor. A file that leads into the Claude config folder or the Talos home is refused (an error). Returns the
 * files changed.
 */
export function removeStaleHooks(agentDir: string, stale: StaleHook[], talosHome?: string): string[] {
  const changed: string[] = []
  for (const file of SETTINGS_FILES) {
    const mine = stale.filter((s) => s.file === file && s.removable)
    if (!mine.length) continue
    const path = join(agentDir, file)
    const c = openChecked(path, mcpProtectedRoots(talosHome), true)
    if (!c) continue
    if (isProblem(c)) throw new Error(c.problem)
    try {
      const s = parseSettings(c.text)
      if (!s?.hooks) continue
      const gone = new Set(mine.map((m) => `${m.event}\0${m.command}`))
      let any = false
      for (const [event, groups] of Object.entries(s.hooks)) {
        if (!Array.isArray(groups)) continue
        const kept = groups
          .map((g) => {
            if (!Array.isArray(g?.hooks)) return g
            const hs = g.hooks.filter((h) => !(typeof h?.command === 'string' && gone.has(`${event}\0${h.command}`)))
            if (hs.length !== g.hooks.length) any = true
            return { ...g, hooks: hs }
          })
          .filter((g) => !Array.isArray(g?.hooks) || g.hooks.length > 0)
        if (kept.length) s.hooks[event] = kept
        else delete s.hooks[event]
      }
      if (!any) continue
      backupChecked(path, c)
      writeThrough(c, `${JSON.stringify(s, null, 2)}\n`)
      changed.push(file)
    } finally {
      closeChecked(c)
    }
  }
  return changed
}
