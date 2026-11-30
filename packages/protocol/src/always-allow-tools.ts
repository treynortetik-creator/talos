// "Always allow" for a Claude Code tool rule (owner roadmap #1: a permission card is approved in one tap, and Always allow stops that
// kind of call from asking again, with a visible way to undo it). The rule is NOT one of ours: it is the rule Claude Code itself
// offered for "Allow for this session" on that call (permission.ts `validSessionOffer`), kept as it was offered. Talos never reads
// a rule's meaning, and never answers a call itself on one: the bridge writes each stored rule, as the rule string Claude Code
// reads (`alwaysToolRuleString`), into `permissions.allow` of the settings file it generates for the session of that scope (Main's,
// or the thread's worker). Claude Code's own engine then decides whether a call is covered: it splits compound commands, lets an
// `ask` rule or a hook's `ask` win, and lets a deny win. A call that engine does not allow still raises its card, as today.
// The list lives in config.json (`always_allow_tools`). Its only writers are the owner's signed tap on a card (the bridge stores the
// rules it holds, after checking the hash the owner signed) and his signed change in Settings. The agent never writes it: it is not
// a row the agent may propose (settings-table.ts) and it is a trust key (config-propose.ts CONFIG_TRUST_KEYS).
// Scope is the PROVEN worker thread id, or `main` for the main session, proved from the hub socket's peer (relay.ts).
import { z } from 'zod'
import { jcs, sha256Hex } from './canonical.ts'
import { IsoTs, ThreadId } from './ids.ts'
import { cleanSessionRules, type SessionRuleT } from './permission.ts'

/** The bridge reads `always_allow_tools` and takes `always` on a permission card: the app offers the button only then. */
export const ALWAYS_ALLOW_TOOLS_FEATURE = 'always-allow-tools/1'
/** Most stored tool rules. A tap that would pass it stores nothing and says so. */
export const ALWAYS_TOOLS_MAX = 50
/** The scope of the main session (every thread that shares it). A worker thread that is itself called `main` has no scope: it asks every time. */
export const MAIN_SCOPE = 'main'
export const AlwaysToolScope = z.union([z.literal(MAIN_SCOPE), ThreadId])
export type AlwaysToolScopeT = z.infer<typeof AlwaysToolScope>

export const AlwaysToolEntry = z.strictObject({
  tool: z.string().min(1),
  content: z.string().min(1),
  scope: AlwaysToolScope,
  added_at: IsoTs,
})
export type AlwaysToolEntryT = z.infer<typeof AlwaysToolEntry>

const same = (
  a: { tool: string; content: string; scope: string },
  b: { tool: string; content: string; scope: string },
) => a.tool === b.tool && a.content === b.content && a.scope === b.scope

/**
 * The list as the file reads it. Lenient, one entry at a time: an entry that is not valid (a shape, or a rule `cleanSessionRules`
 * would never have offered) is dropped, a repeat of (tool, content, scope) keeps its first, entries past ALWAYS_TOOLS_MAX are
 * ignored, and anything that is not a list reads as no list. A dropped entry only means "ask again": the safe side.
 */
export const AlwaysToolList = z
  .unknown()
  .transform((raw): AlwaysToolEntryT[] | undefined => {
    if (!Array.isArray(raw)) return undefined
    const out: AlwaysToolEntryT[] = []
    for (const x of raw) {
      const e = AlwaysToolEntry.safeParse(x)
      if (!e.success || !cleanSessionRules([{ tool: e.data.tool, content: e.data.content }])) continue
      if (alwaysToolRuleString(e.data) === undefined) continue
      if (out.some((o) => same(o, e.data))) continue
      if (out.length >= ALWAYS_TOOLS_MAX) break
      out.push(e.data)
    }
    return out
  })
  .optional()

/** What the owner signs on "Always allow": the rules shown AND the scope they will hold in, so a relay cannot widen the scope the words name. */
export function alwaysToolHash(rules: readonly SessionRuleT[], scope: string): string {
  return `sha256:${sha256Hex(jcs({ always_allow_tool: rules.map((r) => ({ tool: r.tool, content: r.content })), scope }))}`
}

/** A tool name Claude Code writes in a rule: letters, digits, `_`, `-` and `.`, starting with a letter (an MCP tool is `mcp__server__tool`). */
const RULE_TOOL = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/

/**
 * The rule as Claude Code reads it in `permissions.allow`: `Tool(content)`, with a backslash, `(` and `)` in the content escaped the way
 * Claude Code itself writes a rule (so a content with a bracket in it can never end the rule early or become a second one). Undefined
 * for a tool name that is not a plain name: such an entry is never written to a settings file, so that call asks again.
 */
export function alwaysToolRuleString(r: SessionRuleT): string | undefined {
  if (!RULE_TOOL.test(r.tool) || r.content === '') return undefined
  return `${r.tool}(${r.content.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')})`
}

/** The rule strings of one scope, in list order (what the settings file of that scope's session carries in `permissions.allow`). */
export function alwaysToolRuleStrings(list: readonly AlwaysToolEntryT[] | undefined, scope: string): string[] {
  const out: string[] = []
  for (const e of list ?? []) {
    if (e.scope !== scope) continue
    const rule = alwaysToolRuleString(e)
    if (rule !== undefined && !out.includes(rule)) out.push(rule)
  }
  return out
}

/** One rule in plain words: a Bash command is what it runs (a prefix rule, `x:*`, is "any command starting with x"); another tool is named. */
export function alwaysToolRuleWords(r: SessionRuleT): string {
  if (r.tool !== 'Bash') return `use ${r.tool} on \`${r.content}\``
  if (r.content.endsWith(':*') && !r.content.slice(0, -2).includes('*'))
    return `run any command starting with \`${r.content.slice(0, -2)}\``
  if (r.content.includes('*')) return `run any command matching \`${r.content}\``
  return `run \`${r.content}\``
}

/** "the main agent", or the thread's name (the id when no name is known). */
export const alwaysToolScopeWords = (scope: string, threadName?: string): string =>
  scope === MAIN_SCOPE ? 'the main agent' : (threadName ?? scope)

/** The rules in one phrase ("run `git status`", "run `a`, run `b` and use Read on `/x`"). */
export function alwaysToolListWords(rules: readonly SessionRuleT[]): string {
  const each = rules.map(alwaysToolRuleWords)
  return each.length > 1 ? `${each.slice(0, -1).join(', ')} and ${each[each.length - 1]}` : (each[0] ?? '')
}

/** The Always allow button's words on a card: "Always allow: run `git status` in General". */
export const alwaysToolButtonWords = (rules: readonly SessionRuleT[], scopeName: string): string =>
  `Always allow: ${alwaysToolListWords(rules)} in ${scopeName}`

// ---- broad rules: offered, with a plain warning (the owner's rule: capability over safety; warn, never refuse) ----------------------

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh'])
const RUNNERS = new Set([
  'env',
  'xargs',
  'eval',
  'sudo',
  'doas',
  'exec',
  'nohup',
  'time',
  'command',
  'builtin',
  'source',
  '.',
  'timeout',
  'nice',
  'watch',
  'stdbuf',
  'caffeinate',
  'script',
  'parallel',
])
/** Commands that fetch and run any package's code by name: open, they run whatever package the agent names. */
const PACKAGE_RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'uvx', 'pipx'])
/** Two-word forms of the same: they fetch or run whatever they are given next. */
const PACKAGE_RUNNER_PAIRS = new Set([
  'pnpm dlx',
  'pnpm exec',
  'npm exec',
  'npm x',
  'yarn dlx',
  'yarn exec',
  'uv run',
  'bun x',
  'bun run',
  'deno run',
  'pipx run',
  'npm run',
  'pnpm run',
  'yarn run',
  'go run',
  'cargo run',
])
/** Installs that run the package's own install code. */
const INSTALL_PAIRS = new Set([
  'npm install',
  'npm i',
  'npm add',
  'pnpm install',
  'pnpm add',
  'pnpm i',
  'yarn add',
  'pip install',
  'uv pip',
  'uv add',
  'bun add',
  'bun install',
])
/** Package managers: left open, they run any package script or package. */
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'deno', 'uv', 'pip', 'pipx'])
/** Commands whose own arguments can start other commands (find -exec, awk's system()): ANY wildcard after them is enough. */
const ARG_EXEC = new Set(['find', 'awk', 'gawk', 'nawk', 'mawk'])
/** Commands that start others when left open (git aliases and -c settings, make targets). */
const EXEC_CAPABLE = new Set(['git', 'make', 'docker', 'podman', 'kubectl', 'cargo', 'go', 'crontab', 'launchctl'])
/** Two-word forms that run any command or code: `git config` (an alias, a hook path), `git -c`, `docker run` and the like. */
const RUNS_ANY_PAIRS = new Set([
  'git config',
  'git -c',
  'docker run',
  'docker exec',
  'podman run',
  'podman exec',
  'kubectl exec',
  'kubectl run',
])

/** The language an interpreter runs, by the command's name; undefined for any other command. */
function interpreterOf(name: string): string | undefined {
  const n = name.replace(/\*+$/, '').replace(/^.*\//, '')
  if (/^python[0-9.]*$/.test(n) || n === 'py') return 'Python'
  if (n === 'node' || n === 'nodejs' || n === 'bun' || n === 'deno' || n === 'tsx') return 'JavaScript'
  if (/^ruby[0-9.]*$/.test(n)) return 'Ruby'
  if (/^perl[0-9.]*$/.test(n)) return 'Perl'
  if (/^php[0-9.]*$/.test(n)) return 'PHP'
  if (n === 'osascript') return 'AppleScript'
  if (n === 'pwsh' || n === 'powershell') return 'PowerShell'
  if (SHELLS.has(n)) return 'shell'
  return undefined
}

/** A Bash rule's warning, or undefined when it names a command narrowly enough. */
function bashWarning(content: string): string | undefined {
  const tokens = content
    .replace(/:\*$/, ' *')
    .split(/\s+/)
    .filter((t) => t !== '')
  while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0] as string)) tokens.shift()
  const first = tokens[0]
  if (first === undefined) return undefined
  const wild = /[*?]/.test(content)
  // open: nothing after the command but flags and wildcards, so the agent chooses what it runs
  const open = wild && tokens.slice(1).every((t) => t.startsWith('-') || /^[*?]+$/.test(t))
  const name = first.replace(/\*+$/, '').replace(/^.*\//, '')
  const lang = interpreterOf(first)
  if (lang !== undefined && (open || /\*$/.test(first)))
    return `Always allow lets the agent run ANY ${lang === 'shell' ? 'shell' : lang} command`
  if (RUNNERS.has(name) && (open || /\*$/.test(first)))
    return `Always allow lets the agent run ANY command, because \`${name}\` runs whatever follows it`
  const pair = `${name} ${(tokens[1] ?? '').replace(/\*+$/, '')}`
  const rest = tokens.slice(2)
  const pairOpen = wild && rest.every((t) => t.startsWith('-') || /^[*?]+$/.test(t))
  // `uv run python:*`: a runner handed an interpreter, left open
  const pairToInterpreter = wild && rest[0] !== undefined && interpreterOf(rest[0]) !== undefined
  const uvToolRun = pair === 'uv tool' && rest[0] === 'run' && wild
  if (
    (PACKAGE_RUNNERS.has(name) && (open || /\*$/.test(first))) ||
    (PACKAGE_RUNNER_PAIRS.has(pair) && (pairOpen || pairToInterpreter)) ||
    uvToolRun
  ) {
    const runner = PACKAGE_RUNNERS.has(name) ? name : uvToolRun ? 'uv tool run' : pair
    // `npx`, `uvx`, `pnpm dlx` fetch a package; `npm run`, `go run`, `cargo run` run whatever script or program is named
    const fetches =
      PACKAGE_RUNNERS.has(name) ||
      ['pnpm dlx', 'yarn dlx', 'bun x', 'pipx run', 'uv tool run', 'uv run', 'npm exec', 'npm x'].includes(runner)
    return fetches
      ? `Always allow lets the agent run ANY package's code, because \`${runner}\` fetches and runs what it is given`
      : `Always allow lets the agent run ANY package's code, because \`${runner}\` runs whatever script or program it is given`
  }
  if (INSTALL_PAIRS.has(pair) && wild)
    return `Always allow lets the agent install ANY package, and a package runs its own install code (\`${pair}\`)`
  if (PACKAGE_MANAGERS.has(name) && (open || /\*$/.test(first)))
    return `Always allow lets the agent run ANY package's code or script, because \`${name}\` runs what it is given`
  // `find . -exec:*`, `awk -f x.awk:*`: any wildcard after these can add a command of their own
  if (ARG_EXEC.has(name) && wild)
    return `Always allow lets the agent run ANY command, because \`${name}\` can start other commands`
  // left open, `git:*` can be given `-c` settings or aliases that run code, and `make:*` any target
  if (EXEC_CAPABLE.has(name) && (open || /\*$/.test(first)))
    return `Always allow lets the agent run ANY command, because \`${name}\` can start other commands`
  // `docker compose run|exec|up` runs a container's command; `docker compose logs`, `ps` and the like do not
  if ((pair === 'docker compose' || pair === 'podman compose') && wild && ['run', 'exec', 'up'].includes(rest[0] ?? ''))
    return `Always allow lets the agent run ANY command, because \`${pair} ${rest[0]}\` can run what it is given`
  if (RUNS_ANY_PAIRS.has(pair) && wild)
    return `Always allow lets the agent run ANY command, because \`${pair}\` can run what it is given`
  if (name === 'ssh' && wild) return 'Always allow lets the agent run ANY command on another computer, through `ssh`'
  // a wildcard in the command's own name: any command that starts or looks like it
  if (/[*?]/.test(first)) return `Always allow lets the agent run ANY command that matches \`${first}\``
  return undefined
}

const READS = new Set(['Read', 'Glob', 'Grep'])
const CHANGES = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

/** Files a shell (or the login) runs by itself at its next start: changing one runs code later, unseen. */
const STARTUP_FILES =
  /(^|\/)((\.zshrc|\.zshenv|\.zprofile|\.zlogin|\.bashrc|\.bash_profile|\.bash_login|\.profile)(?=$|[*?])|\.config\/fish\/|Library\/LaunchAgents\/)/

/** A path rule's warning: a `**` glob rooted at the home folder or above (two folders deep or fewer, or `~`), or a startup file. */
function pathWarning(tool: string, content: string): string | undefined {
  if (!READS.has(tool) && !CHANGES.has(tool)) return undefined
  if (CHANGES.has(tool) && STARTUP_FILES.test(content))
    return 'Always allow lets the agent change a file that runs by itself later (a shell or login start file), so it can run ANY command'
  if (!content.includes('**')) return undefined
  const cut = content.search(/[*?]/)
  const literal = content.slice(0, cut < 0 ? content.length : cut)
  const dir = literal.endsWith('/') ? literal : literal.slice(0, literal.lastIndexOf('/') + 1)
  const parts = dir.split('/').filter((p) => p !== '')
  const home = parts[0] === '~'
  const depth = home ? parts.length + 1 : parts.length
  if (depth > 2) return undefined
  const what = READS.has(tool) ? 'read' : 'change'
  // in Claude Code a single leading `/` is the project's root, `//` the file system's, `~` the home folder
  if (!home && literal.startsWith('/') && !literal.startsWith('//'))
    return `Always allow lets the agent ${what} ANY file ${dir === '/' ? 'in the project' : `in the project's \`${dir.slice(1)}\` folder`}`
  if (dir === '') return `Always allow lets the agent ${what} ANY file, anywhere`
  return `Always allow lets the agent ${what} ANY file in ${home && parts.length === 1 ? 'your home folder' : `\`${dir.replace(/^\/\//, '/')}\``}`
}

/**
 * A file tool's rule whose path starts with a single `/`: Claude Code reads that against the project when the rule comes from the session
 * or the command line, but against the settings FILE's own folder when it is written in a `--settings` file. Such a rule is kept out of
 * the files Talos writes (it would never match there; that session asks for it), and goes in only where it means the project.
 */
export function projectRelativeRule(r: SessionRuleT): boolean {
  return (READS.has(r.tool) || CHANGES.has(r.tool)) && r.content.startsWith('/') && !r.content.startsWith('//')
}

/** The plain warning for one rule that is far broader than it looks, or undefined. */
export function alwaysToolRuleWarning(r: SessionRuleT): string | undefined {
  return r.tool === 'Bash' ? bashWarning(r.content) : pathWarning(r.tool, r.content)
}

/** The warnings for a card's rules, one phrase each, never repeated; undefined when none is broad. Shown on the button itself. */
export function alwaysToolWarning(rules: readonly SessionRuleT[]): string | undefined {
  const all = [...new Set(rules.map(alwaysToolRuleWarning).filter((w): w is string => w !== undefined))]
  return all.length > 0 ? all.join('; ') : undefined
}
