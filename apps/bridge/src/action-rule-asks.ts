// The kit's "ask first" rules on the phone (kit/hooks/action-rules.py; audit item 28, Pantheon 2026-11-15). An ask rule (push to
// main, a deploy, a publish, a send through a connector...) used to be approved by `action-rules.py approve`, which a session can
// run itself; the approval was a file it could also write. Now, with a Talos app on the machine, the approval is the owner's own
// signed tap on a card that shows the exact call, and it lives HERE, in this process, never in a file:
//   - `approve` asks over the hub socket (`ask_rule`): this raises one "Allow once: <rule>" card per call (asking again waits on
//     the same card) and answers when the owner taps. The card stays open if the asker gives up waiting.
//   - the PreToolUse check asks over the hub socket (`rule_take`) and is let through only when an approval for exactly this call,
//     from this same session, is here; it is used up by that one call.
//   - "Always allow <kind>" works as on the agent's own send cards (always-allow.ts): a rule of a send kind the owner always allows
//     is approved at once with a line in the thread, and the card's "Always allow" button adds the kind, from the signed tap only.
//     The kind is the BRIDGE's call, never the asker's (Delphi's review): only a starter rule in SHIPPED_ASK_RULES has one, and
//     only for a call every matching starter rule gives that same kind. A rule of the owner's file, or a rule id put on another call, is no
//     kind, so a card.
// The call is bound by its exact text: a Bash command and its folder, or any other tool's whole input. Only Claude's own label for
// a call to a few of Claude Code's tools (LABELLED_TOOLS) is left out; a connector's `description` can be text it sends, so it is
// bound and on the card. A call, tool name or folder the card cannot show whole gets no card (`too_long`): nothing is cut.
// Nothing a session sends can approve: an approval is made only in onResolved(), after inbound checked the owner's signature and
// the ledger, or by an always-allow the owner set. A restart forgets every approval (fail closed: the action asks again).
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  bindingFrom,
  Card,
  type CardBinding,
  type CardT,
  clipUnits,
  newId,
  payloadHash,
  permissionCallTail,
  permissionVisibleText,
  type SendKind,
  validateCard,
  visibleText,
} from '@talos-app/protocol'
import { addFromOwnerTap, allowWithoutCard, alwaysAllowedNow } from './always-allow.ts'
import type { LedgerRow } from './cards-ledger.ts'
import { type BridgeContext, defaultThreadRef, threadRef } from './context.ts'
import { liveRuleProblemsAsync } from './doctor-guards.ts'
import { cardCreateFrame, cardUpdateFrame } from './frames-out.ts'
import { agentDirFromEnv } from './last-good.ts'
import { sdkMainState } from './main-wake.ts'
import { gazetteerPath } from './memory/reflex.ts'
import { systemNotification } from './notify.ts'
import { foldWhitespace } from './permission/hook-render.ts'
import { stepCutOff } from './step-jobs/service.ts'
import { assertFrameFits, type DurableResult } from './transport.ts'

/** An approval is good for one use, this long after the tap (the kit's old default). */
export const RULE_APPROVAL_MS = 15 * 60_000
/** An unanswered card lives an hour. */
export const RULE_CARD_EXPIRY_MS = 3600_000
/** At most this many "Allow once" cards wait at once; a session asking for more is told to wait. */
export const RULE_MAX_PENDING = 8
const MAX_BODY = 20_000
/** The longest tool name or folder a row of the card holds (Card `destination`). */
const MAX_ROW = 500

export const RULE_TEXT = {
  title: (rule: string) => clipUnits(`Allow once: ${rule}`, 120),
  summary: (why: string) => clipUnits(why.trim() || 'One of your "ask me first" rules stopped this.', 280),
  warning: 'Runs exactly this, once. Anything else asks again.',
  allowed: 'Allowed once. Your agent can run it now.',
  used: 'Allowed once. The bridge restarted before it was used, so your agent has to ask again.',
} as const

/**
 * Where the kit's kill switch for the action rules is for the agent folder this bridge serves (TALOS_AGENT_DIR): the file
 * `action-rules.off` in the kit's hook state folder (kit/hooks/_talos_common.py state_dir(), which names it from the REAL path).
 * Worked out here, never taken from the hook. Undefined when the bridge does not know the agent folder.
 */
export function ruleKillSwitchPath(env: Record<string, string | undefined> = process.env): string | undefined {
  const dir = agentDirFromEnv(env)
  if (!dir) return undefined
  let real = dir
  try {
    real = realpathSync(dir)
  } catch {
    // a folder that is gone: the kit names its state folder from the path it was started in
  }
  return join(dirname(gazetteerPath(real, env)), 'action-rules.off')
}

type RuleFileLook = { state: 'unknown' } | { state: 'fine' | 'broken'; hash: string; line?: number }
/** What was found for a file's content, kept for 30 s (broken or fine), and the look still under way, so repeated asks run python once. */
const RULE_LOOK_MS = 30_000
const lookCache = new Map<string, { at: number; look: Promise<RuleFileLook> }>()

/**
 * What this bridge finds out for itself about one of the two rule files of the kit's action rules (never from the hook, whose
 * word is only a request to look): the file's own content hash, and whether `action-rules.py test` (the run doctor uses) finds it
 * broken, with the line to fix. Only the agent folder's starter file and the owner's own file are ever read. `unknown` when the
 * bridge does not know the agent folder. The run is async (the bridge is never held still by it) and its answer is kept 30 s per
 * file and content, however often asked, so a flood of requests runs python once. `opts` is for tests.
 */
export async function inspectRuleFile(
  file: 'shipped' | 'user',
  env: Record<string, string | undefined> = process.env,
  opts: {
    run?: (agentDir: string, env: Record<string, string | undefined>) => Promise<string[]>
    now?: () => number
  } = {},
): Promise<RuleFileLook> {
  const agentDir = agentDirFromEnv(env)
  if (!agentDir) return { state: 'unknown' }
  const path =
    file === 'shipped'
      ? join(agentDir, 'hooks', 'action-rules.yaml')
      : join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config'), 'talos', 'action-rules.yaml')
  let bytes: Buffer
  try {
    bytes = readFileSync(path).subarray(0, 200_001)
  } catch {
    bytes = Buffer.from('missing')
  }
  const hash = createHash('sha256').update(bytes).digest('hex')
  const now = (opts.now ?? Date.now)()
  const key = `${agentDir}\0${file}\0${hash}`
  const kept = lookCache.get(key)
  if (kept && now - kept.at < RULE_LOOK_MS) return kept.look
  if (lookCache.size >= 100) lookCache.clear()
  const label = file === 'shipped' ? 'starter rules' : 'your rules'
  const look = (opts.run ?? liveRuleProblemsAsync)(agentDir, env).then((problems): RuleFileLook => {
    const found = problems.find((l) => l.startsWith(label))
    if (!found) return { state: 'fine', hash }
    const lines = [...found.matchAll(/line (\d+)/g)]
    const line = lines.length > 0 ? Number(lines[lines.length - 1]?.[1]) : undefined
    return { state: 'broken', hash, ...(line ? { line } : {}) }
  })
  lookCache.set(key, { at: now, look })
  return look
}

/**
 * The one line the owner gets when a rule file of the kit's action rules cannot be read (kit/hooks/action-rules.py `rule_notice`).
 * Written here from structured fields only, never from text the hook sends: the hook is a session's, and what it sends may be
 * forged. `line` is where the file needs fixing, when the hook knows it. `offPath` is the kill switch to create to turn the rules
 * off, so the owner is never stuck (without it, the environment switch the kit also honours).
 */
export function ruleFileNotice(n: {
  file: 'shipped' | 'user'
  line?: number
  unattended?: boolean
  offPath?: string
}): string {
  const doing = n.unattended
    ? 'refusing every action it checks (a run with nobody to answer)'
    : 'asking before every action it checks'
  const off = n.offPath
    ? `create ${n.offPath} to turn these rules off`
    : 'set TALOS_ACTION_RULES_OFF=1 to turn these rules off'
  if (n.file === 'shipped')
    return `The starter rules file that came with Talos (hooks/action-rules.yaml) cannot be read; Talos is ${doing} until you reinstall or upgrade the kit, or ${off}.`
  return `Your rules file (~/.config/talos/action-rules.yaml) has an error${n.line ? ` on line ${n.line}` : ''}; Talos is ${doing} until it is fixed, or ${off}.`
}

/** Who asks: `thread` for a thread session the hub proved, absent for the main session. */
export type RuleCall = {
  thread?: string
  rule: string
  tool_name: string
  tool_input: unknown
  cwd?: string
}
export type RuleAsk = RuleCall & { why?: string }

/**
 * Every "ask" rule of kit/hooks/action-rules.yaml as shipped, in its order, with its send kind or null (a test keeps the two the
 * same). `send` is email for a mail tool, else message. The owner's own rules file is never read for this: a session can write
 * to it.
 */
export const SHIPPED_ASK_RULES: readonly {
  id: string
  kind: SendKind | 'send' | null
  tool: string
  command?: string
}[] = [
  {
    id: 'github-repo-public-or-delete',
    kind: null,
    tool: 'Bash',
    command:
      '(?:^|[;&|(\\n`]|=[^\\s;&|(`=]*`[^\\s;&|(=]*[^\\S\\n])[^\\S\\n]*(?:sudo\\s+|env\\s+[^\\s=]+=\\S*\\s+|time\\s+|exec\\s+|command\\s+|[A-Za-z_][A-Za-z0-9_]*=[^\\s;&|(`]*[^\\S\\n]+)*gh\\s+(?:repo\\s+(?:edit\\b[^\\n;&|]{0,2000}--visibility[\\s=]+public|create\\b[^\\n;&|]{0,2000}--public|delete)|api\\b(?:[^\\n;&|]{0,2000}(?:private=[\'"]?false|visibility=[\'"]?public)|(?=[^\\n;&|]{0,2000}(?:-X|--method)[\\s=]*[\'"]?[Dd][Ee][Ll][Ee][Tt][Ee]\\b)(?=[^\\n;&|]{0,2000}repos/)))',
  },
  {
    id: 'github-long-command',
    kind: null,
    tool: 'Bash',
    command: '\\bgh\\s+(?:repo|api)\\b[^\\n;&|]{2000}',
  },
  {
    id: 'github-account',
    kind: null,
    tool: 'Bash',
    command:
      '(?:^|[;&|(\\n`])\\s*(?:sudo\\s+|env\\s+[^\\s=]+=\\S*\\s+|time\\s+|exec\\s+)*gh\\s+auth\\s+(?:switch|login|refresh|logout)\\b',
  },
  {
    id: 'push-to-main',
    kind: 'push',
    tool: 'Bash',
    command:
      '(?:^|[;&|(\\n`])\\s*(?:sudo\\s+|env\\s+[^\\s=]+=\\S*\\s+|time\\s+|exec\\s+)*git\\s+(?:-C\\s+\\S+\\s+)?push\\b[^;&|\\n]*(?<![\\w/.-])(?:main|master)(?![\\w.-])',
  },
  {
    id: 'deploy-or-publish',
    kind: 'deploy',
    tool: 'Bash',
    command:
      '(?:^|[;&|(\\n`])\\s*(?:sudo\\s+|env\\s+[^\\s=]+=\\S*\\s+|time\\s+|exec\\s+)*(?:vercel\\s+(?:deploy|--prod)|netlify\\s+deploy|railway\\s+(?:up|deploy|redeploy)|fly(?:ctl)?\\s+deploy|wrangler\\s+(?:deploy|publish)|firebase\\s+deploy|heroku\\s+(?:release|deploy)|terraform\\s+apply|kubectl\\s+(?:apply|delete)|(?:npm|pnpm|yarn)\\s+publish|twine\\s+upload|cargo\\s+publish|gem\\s+push|docker\\s+push)\\b',
  },
  {
    id: 'github-release-or-public',
    kind: 'publish',
    tool: 'Bash',
    command:
      '(?:^|[;&|(\\n`])\\s*(?:sudo\\s+|env\\s+[^\\s=]+=\\S*\\s+|time\\s+|exec\\s+)*gh\\s+release\\s+(?:create|delete|edit)',
  },
  {
    id: 'destructive-via-connector',
    kind: null,
    tool: 'mcp__.*__[A-Za-z0-9_.-]*(?:publish|share(?!d[_-]drives?(?:[_-]metadata)?$)|trash|delete|schedule)[A-Za-z0-9_.-]*',
  },
  {
    id: 'send-or-publish-via-connector',
    kind: 'send',
    tool: 'mcp__.*__[A-Za-z0-9_.-]*(?:send|reply|forward|post_|post-(?!search$|database-query$))[A-Za-z0-9_.-]*',
  },
]

// ---- the everyday spellings of a command. The same reader is in kit/hooks/action-rules.py (everyday_forms): change both. A test
// compares the two.
/** A command may start after one of these, quoted or not, as in the rules. */
const START = /[;&|(\n`]/g
const STARTS = ';&|(\n`'
const BLANKS = /[ \t]*/y
const PLAIN = /[^ \t\n;&|()'"`\\${}]+/y
const BEFORE = /(?:sudo|time|exec|(env))(?=[ \t])/y
const ASSIGN = /[A-Za-z_][A-Za-z0-9_]*\+?=/y
const ENV_ASSIGN = /['"]?[A-Za-z_][A-Za-z0-9_]*=/y
const RUNNER = /(?:npx|bunx|pnpm[ \t]+dlx)(?=[ \t])/y
const VERSION = /([A-Za-z][A-Za-z0-9_-]*)@[^ \t\n;&|()'"`]*/y
const TOOL = /(git|kubectl)(?=[ \t])/y
/** The options whose value is the NEXT word; any other option is one word, so `git --no-pager stash push main` is no push. */
const VALUE_OPTIONS = {
  runner: /(?:-p|--(?:package|registry|cache|prefix|userconfig|workspace))(?=[ \t])/y,
  git: /(?:-[Cc]|--(?:git-dir|work-tree|namespace|super-prefix|config-env|attr-source))(?=[ \t])/y,
  kubectl:
    /(?:-[nsv]|--(?:namespace|context|cluster|user|kubeconfig|server|token|as|as-group|as-uid|certificate-authority|client-certificate|client-key|tls-server-name|request-timeout|cache-dir|username|password|profile|profile-output|log-flush-frequency|vmodule))(?=[ \t])/y,
}
const MAX_NEST = 6

const matchAt = (re: RegExp, text: string, i: number): RegExpExecArray | null => {
  re.lastIndex = i
  return re.exec(text)
}
/** Past what `re` matches at i; i itself when it does not match. */
const past = (re: RegExp, text: string, i: number): number => i + (matchAt(re, text, i)?.[0].length ?? 0)

/**
 * Where the shell word at i ends (quotes, escapes, $(...), ${...} and backquotes included), or null: no word there, one that never
 * ends, or one another start already reads in the same state. That last check keeps the whole reading linear: two readings in one
 * state go on the same way, and only a few states exist, so no part of the text is read more than a few times.
 */
function wordEnd(text: string, from: number, where: string, seen: Set<string>): number | null {
  const n = text.length
  let i = from
  let nest = '' // what is open, outermost first: ' " ` ( { and $ for $'...'
  while (i < n) {
    const c = text.charAt(i)
    const top = nest.slice(-1)
    if (c === '\\' || STARTS.includes(c)) {
      const key = `${i} ${where} ${nest}`
      if (seen.has(key)) return null
      seen.add(key)
    }
    const next = text.charAt(i + 1)
    let push = ''
    if (top === "'") {
      if (c === "'") nest = nest.slice(0, -1)
    } else if (c === '\\') i += 1
    else if (top === '$') {
      if (c === "'") nest = nest.slice(0, -1)
    } else if (c === '$' && (next === '(' || next === '{')) {
      push = next
      i += 1
    } else if (c === '`') {
      if (nest.includes('`')) nest = nest.slice(0, nest.indexOf('`'))
      else push = c
    } else if (c === '"') {
      if (top === '"') nest = nest.slice(0, -1)
      else push = c
    } else if (top === '"') {
      // plain text in double quotes
    } else if (c === '$' && next === "'") {
      push = '$'
      i += 1
    } else if (c === "'") push = nest.endsWith('"{') ? '' : c
    else if (top === '(') {
      if (c === '(') push = c
      else if (c === ')') nest = nest.slice(0, -1)
    } else if (top === '{') {
      if (c === '}') nest = nest.slice(0, -1)
    } else if (!top && ' \t\n;&|()'.includes(c)) return i > from ? i : null
    if (push) {
      if (nest.length >= MAX_NEST) return null
      nest += push
    }
    i += 1
    if (i < n && !nest) i = past(PLAIN, text, i)
  }
  return i === n && !nest && i > from ? n : null
}

/** Past the options at i, or null when one of them cannot be read. */
function optionsEnd(text: string, from: number, where: keyof typeof VALUE_OPTIONS, seen: Set<string>): number | null {
  let i = from
  while (text.charAt(i) === '-') {
    const m = matchAt(VALUE_OPTIONS[where], text, i)
    const end = wordEnd(text, m ? past(BLANKS, text, i + m[0].length) : i, where, seen)
    if (end === null) return null
    i = past(BLANKS, text, end)
  }
  return i
}

/** The [from, to] parts to leave out of the command that starts at `at`, in order. */
function extraWords(text: string, at: number, seen: Set<string>): [number, number][] {
  const first = past(BLANKS, text, at)
  const cuts: [number, number][] = []
  let i = first
  let extra = false
  let env = false
  for (;;) {
    const before = matchAt(BEFORE, text, i)
    if (before) {
      env ||= before[1] !== undefined
      i = past(BLANKS, text, i + before[0].length)
      continue
    }
    if (!matchAt(env ? ENV_ASSIGN : ASSIGN, text, i)) break
    const end = wordEnd(text, i, env ? 'env' : 'assign', seen)
    if (end === null) return []
    i = past(BLANKS, text, end)
    extra = true
  }
  const runner = matchAt(RUNNER, text, i)
  if (runner) {
    const end = optionsEnd(text, past(BLANKS, text, i + runner[0].length), 'runner', seen)
    if (end === null) return []
    i = end
    extra = true
  }
  // no command after them: `A=b` on a line of its own
  if (i >= text.length || `${STARTS})`.includes(text.charAt(i))) return []
  if (extra) cuts.push([first, i])
  const version = runner ? matchAt(VERSION, text, i) : null
  if (version?.[1]) cuts.push([i + version[1].length, i + version[0].length])
  const tool = matchAt(TOOL, text, i)
  if (tool) {
    const opts = past(BLANKS, text, i + tool[0].length)
    const end = optionsEnd(text, opts, tool[1] === 'git' ? 'git' : 'kubectl', seen)
    if (end === null) return []
    if (end > opts) cuts.push([opts, end])
  }
  return cuts
}

/**
 * The command without the extra words, once per layer: parts that overlap (a command inside another one's value) go to a text of
 * their own, so each is read with the other left as written.
 */
function withoutExtraWords(command: string): string[] {
  const seen = new Set<string>()
  const layers: [number, number][][] = []
  for (const at of [0, ...[...command.matchAll(START)].map((m) => m.index + 1)]) {
    const cuts = extraWords(command, at, seen)
    const from = cuts[0]?.[0]
    if (from === undefined) continue
    const layer = layers.find((l) => (l.at(-1)?.[1] ?? 0) <= from)
    if (layer) layer.push(...cuts)
    else layers.push(cuts)
  }
  return layers.map((layer) => {
    let out = ''
    let at = 0
    for (const [a, b] of layer) {
      out += command.slice(at, a)
      at = b
    }
    return out + command.slice(at)
  })
}

/**
 * The other texts a rule is searched in, besides the command as written: its backslash line breaks joined, and the same without the
 * words an everyday spelling adds to the plain command: VAR=value (after env too), npx, bunx or pnpm dlx with their options and an
 * @version, and the options between git or kubectl and the subcommand. The rules keep naming the plain command only, and the
 * command as written is always searched too, so this can only add a match.
 */
export function everydayForms(command: string): string[] {
  const joined = command.replace(/\\([\s\S])/g, (all, next) => (next === '\n' ? '' : all))
  return [...(joined === command ? [] : [joined, ...withoutExtraWords(command)]), ...withoutExtraWords(joined)]
}

/** `texts`: the command as written and its everyday forms; empty when the call has no command. */
const matchesRule = (r: (typeof SHIPPED_ASK_RULES)[number], tool: string, texts: readonly string[]): boolean => {
  try {
    if (!new RegExp(`^(?:${r.tool})$`).test(tool)) return false
    // the COMMAND alone, never the folder (Delphi 2026-11-15: a folder named "a;git push origin main" must not make a call look
    // like a push); the folder is in the approval's key all the same
    if (r.command === undefined) return true
    const re = new RegExp(r.command)
    return texts.some((text) => re.test(text))
  } catch {
    return false
  }
}

/**
 * The send kind of this call, decided here, never by the asker (Delphi 2026-11-15). The named rule must be a shipped ask rule
 * with a kind that matches the call, AND every shipped ask rule that matches the call must have that same kind (one exception: a push chained with a deploy is the deploy): the hook stops at
 * the first rule that matches, so `git push origin main && gh repo delete x` is named push-to-main, and a repository delete
 * riding on a deploy must still be a card. Anything else is null: a card.
 */
export function ruleKindOf(c: RuleCall): SendKind | null {
  const named = SHIPPED_ASK_RULES.find((x) => x.id === c.rule)
  if (!named?.kind) return null
  const command = (c.tool_input as { command?: unknown } | null)?.command
  const texts = typeof command === 'string' ? [command, ...everydayForms(command)] : []
  if (!matchesRule(named, c.tool_name, texts)) return null
  const kindOf = (k: SendKind | 'send'): SendKind =>
    k === 'send' ? (/mail/i.test(c.tool_name) ? 'email' : 'message') : k
  const kinds = new Set<SendKind>()
  for (const r of SHIPPED_ASK_RULES) {
    if (!matchesRule(r, c.tool_name, texts)) continue
    if (!r.kind) return null
    kinds.add(kindOf(r.kind))
  }
  // a push chained with a deploy is the deploy (the stricter: a push grant alone never covers it, a deploy grant covers both)
  if (kinds.size === 2 && kinds.has('push') && kinds.has('deploy')) return 'deploy'
  const want = kindOf(named.kind)
  return kinds.size === 1 && kinds.has(want) ? want : null
}
/** `allow` and `deny` come only from the owner's signed tap (or a kind he always allows); everything else is `none`. */
export type RuleAnswer = { decision: 'allow' | 'deny' | 'none'; reason: string }

/** JSON with every object's keys in order, so the same input always hashes the same. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical)
  if (v && typeof v === 'object')
    return Object.fromEntries(
      Object.keys(v as Record<string, unknown>)
        .sort()
        .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
    )
  return v
}

/** Claude Code's own tools whose top-level `description` is Claude's label for the call, never part of what it does. */
const LABELLED_TOOLS: ReadonlySet<string> = new Set(['Bash', 'Agent', 'Task', 'Monitor'])

/**
 * What the approval is bound to, and what the card shows: a Bash command as text, anything else as its whole input. `shown` is
 * drawn the way a permission card draws a call (docs/CLAUDE-CODE.md C3.9): space runs and line breaks folded to visible markers,
 * hidden and direction-changing characters as [U+XXXX], so the owner approves what he can see.
 */
export function ruleCallShape(tool: string, input: unknown): { bound: unknown; shown: string } | undefined {
  // a call with no input is `{}`; a list or bare text is no tool input, and must not read as an empty call
  if (input !== undefined && (typeof input !== 'object' || input === null || Array.isArray(input))) return undefined
  const i = (input ?? {}) as Record<string, unknown>
  if (tool === 'Bash') {
    if (typeof i.command !== 'string' || !i.command.trim()) return undefined
    // every field but Claude's description and the time limit: one that changes what runs (dangerouslyDisableSandbox, say)
    // is bound and shown, so a sandboxed yes never covers an unsandboxed call
    const { description: _d, timeout: _t, ...bound } = i
    const plain = Object.keys(bound).length === 1
    return {
      bound,
      shown: permissionVisibleText(foldWhitespace(plain ? i.command : JSON.stringify(canonical(bound)))),
    }
  }
  const { description: _d, ...unlabelled } = i
  const bound = LABELLED_TOOLS.has(tool) ? unlabelled : i
  try {
    return { bound, shown: permissionVisibleText(foldWhitespace(JSON.stringify(canonical(bound)))) }
  } catch {
    return undefined
  }
}

/** The approval's key: who asked, the rule, its kind (as decided here), the tool, the bound call and the folder. */
export function ruleCallKey(c: RuleCall): string | undefined {
  const shape = ruleCallShape(c.tool_name, c.tool_input)
  if (!shape) return undefined
  const text = JSON.stringify(
    canonical({
      who: c.thread ?? '',
      rule: c.rule,
      kind: ruleKindOf(c),
      tool: c.tool_name,
      call: shape.bound,
      cwd: c.cwd ?? '',
    }),
  )
  return createHash('sha256').update(text).digest('hex')
}

/** A card this file made. */
export function isRuleAskCard(binding: Pick<CardBinding, 'payload'>): boolean {
  const p = binding.payload as Record<string, unknown> | null | undefined
  return typeof p === 'object' && p !== null && typeof p.action_rule === 'object' && p.action_rule !== null
}

type RulePayload = { rule: string; key: string; kind: SendKind | null; session?: true }
const payloadOf = (row: Pick<LedgerRow, 'binding'>): RulePayload | undefined =>
  isRuleAskCard(row.binding) ? (row.binding.payload as { action_rule: RulePayload }).action_rule : undefined

export class ActionRuleAsks {
  /** key -> until (epoch ms). One use each. */
  private readonly approvals = new Map<string, number>()
  /** key -> people waiting on its open card. */
  private readonly waiters = new Map<string, Set<(a: RuleAnswer) => void>>()
  /** key -> its open card. */
  private readonly cards = new Map<string, string>()

  constructor(private readonly ctx: BridgeContext) {}

  /** A send of an always allowed kind in a step a restart cut off. Main's call does not say its thread; its running turn does. */
  private cutOff(c: RuleCall): string | undefined {
    const { ctx } = this
    return stepCutOff(ctx, c.thread ?? sdkMainState(ctx.paths.home, ctx.clock.now())?.state.turn_thread_id)
  }

  private live(): boolean {
    return this.ctx.mode === 'live' && !this.ctx.worker && !this.ctx.superseded
  }

  /**
   * The PreToolUse check: an approval for exactly this call is used up and let through; a rule of a send kind the owner always
   * allows goes through with its line in the thread (as the agent's own card does); anything else is `none`.
   */
  async take(c: RuleCall): Promise<RuleAnswer> {
    if (!this.live()) return { decision: 'none', reason: 'not_live' }
    const key = ruleCallKey(c)
    const shape = ruleCallShape(c.tool_name, c.tool_input)
    if (!key || !shape) return { decision: 'none', reason: 'unreadable' }
    const until = this.approvals.get(key)
    this.approvals.delete(key)
    if (until === undefined) {
      const kind = ruleKindOf(c)
      if (!kind || !alwaysAllowedNow(this.ctx, kind) || this.cutOff(c))
        return { decision: 'none', reason: 'not_approved' }
      await this.allowAlways(c, kind, shape.shown)
      return { decision: 'allow', reason: 'always' }
    }
    if (this.ctx.clock.now() > until) return { decision: 'none', reason: 'expired' }
    this.ctx.log.info('action rule: used an approval', { rule: c.rule })
    return { decision: 'allow', reason: 'owner' }
  }

  /**
   * `approve`: an approval for this call, from a kind the owner always allows or from his tap on the card raised here. Waits up
   * to waitMs from the start, the send of the card included (and while the asker is connected); the card stays open after that, and a tap still makes the approval.
   */
  async ask(c: RuleAsk, signal: AbortSignal, waitMs: number): Promise<RuleAnswer> {
    const { ctx } = this
    const none = (reason: string): RuleAnswer => ({ decision: 'none', reason })
    if (!this.live()) return none('not_live')
    const shape = ruleCallShape(c.tool_name, c.tool_input)
    const key = ruleCallKey(c)
    if (!shape || !key) return none('unreadable')
    const now = ctx.clock.now()
    const have = this.approvals.get(key)
    if (have !== undefined && have >= now) return { decision: 'allow', reason: 'already' }
    const kind = ruleKindOf(c)
    const thread = c.thread ?? defaultThreadRef(ctx).id
    const always = kind !== null && alwaysAllowedNow(ctx, kind)
    const unsure = always ? this.cutOff(c) : undefined
    if (kind && always && !unsure) {
      this.approvals.set(key, now + RULE_APPROVAL_MS)
      await this.allowAlways(c, kind, shape.shown)
      return { decision: 'allow', reason: 'always' }
    }
    // no relay shows this card. The kit says after it: "The owner can answer the prompt instead." The Mac app's small window shows that prompt.
    if (!ctx.env.relayUrl) return none("a card can't be shown here")
    // From here to the ledger write nothing awaits: two asks for one call make one card.
    const open = this.cards.get(key)
    if (!(open && ctx.ledger.get(open)?.state === 'pending')) {
      if (open) this.forget(key, none('closed'))
      // the owner approves only what he can see: whoever wrote the call also chose what a cut would hide, so nothing is cut
      if (shape.shown.length > MAX_BODY) return none('too_long')
      if ([c.tool_name, c.cwd ?? ''].some((v) => permissionVisibleText(v).length > MAX_ROW)) return none('too_long')
      const pending = ctx.ledger.list('pending').filter((r) => r.actor === 'bridge' && isRuleAskCard(r.binding)).length
      if (pending >= RULE_MAX_PENDING) return none('busy')
      const card = this.card(c, key, kind, thread, shape.shown, now, unsure)
      if (typeof card === 'string') {
        ctx.log.warn('action rule card not drawn', { why: card })
        return none('unreadable')
      }
      const frame = cardCreateFrame(now, card)
      try {
        assertFrameFits(frame)
      } catch {
        return none('too_long')
      }
      ctx.ledger.create(card, 'bridge')
      this.cards.set(key, card.id)
      // The asker waits from here, before the send: a tap, an expiry or a send that fails is heard.
      const answer = this.wait(key, signal, waitMs)
      // Not awaited: the send can take many seconds, and a tap, an expiry or the asker leaving must be heard meanwhile.
      // The send starts here, before ask() returns (the Promise executor runs at once, and a synchronous throw from it becomes a
      // rejection). A throw in the handlers is logged if the logger still works, never left unhandled.
      const quietly = (what: string, f: () => void) => {
        try {
          f()
        } catch (e) {
          try {
            ctx.log.warn(`action rule card: ${what} failed`, { card: card.id, error: (e as Error).message })
          } catch {}
        }
      }
      void new Promise<DurableResult>((r) => r(ctx.transport.sendDurable(frame))).then(
        () =>
          quietly('posted', () => {
            ctx.expiry?.sync()
            ctx.log.info('action rule card posted', { card: card.id, rule: c.rule })
          }),
        (e) => {
          // first, and only this card's own waiters: a newer card for the same call is not touched by an older card's late failure
          if (this.cards.get(key) === card.id) this.forget(key, none('send_failed'))
          quietly('expire', () => {
            ctx.ledger.expire(card.id)
            ctx.log.warn('action rule card not sent', { error: (e as Error).message })
          })
        },
      )
      return answer
    }
    return this.wait(key, signal, waitMs)
  }

  private async allowAlways(c: RuleCall, kind: SendKind, shown: string): Promise<void> {
    this.ctx.log.info('action rule: always allowed', { rule: c.rule, kind })
    const thread = c.thread ?? defaultThreadRef(this.ctx).id
    await allowWithoutCard(this.ctx, { kind, title: `${c.rule}: ${shown}`, thread_id: thread, rule: c.rule })
  }

  private wait(key: string, signal: AbortSignal, waitMs: number): Promise<RuleAnswer> {
    const { ctx } = this
    return new Promise<RuleAnswer>((resolve) => {
      const set = this.waiters.get(key) ?? new Set()
      this.waiters.set(key, set)
      let timer: unknown
      const end = (a: RuleAnswer) => {
        set.delete(end)
        ctx.clock.clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        resolve(a)
      }
      const onAbort = () => end({ decision: 'none', reason: 'gone' })
      set.add(end)
      if (signal.aborted) return onAbort()
      signal.addEventListener('abort', onAbort, { once: true })
      timer = ctx.clock.setTimeout(() => end({ decision: 'none', reason: 'waiting' }), waitMs)
    })
  }

  private forget(key: string, a: RuleAnswer) {
    this.cards.delete(key)
    const set = this.waiters.get(key)
    this.waiters.delete(key)
    for (const w of [...(set ?? [])]) w(a)
  }

  private card(
    c: RuleAsk,
    key: string,
    kind: SendKind | null,
    thread: string,
    shown: string,
    now: number,
    unsure: string | undefined,
  ): CardT | string {
    const candidate = {
      id: newId('c'),
      thread_id: thread,
      kind: kind ?? ('generic' as const),
      title: clipUnits(visibleText(RULE_TEXT.title(c.rule)), 120),
      summary: clipUnits(`${unsure ? `${unsure} ` : ''}${visibleText(RULE_TEXT.summary(c.why ?? ''))}`, 280),
      destination: [
        { label: 'Tool', value: permissionVisibleText(c.tool_name) },
        ...(c.cwd ? [{ label: 'Folder', value: permissionVisibleText(c.cwd) }] : []),
      ],
      body: shown,
      body_format: 'plain' as const,
      // the end of the call, pinned, as on a permission card: a long call cannot hide its last part below the fold
      fields: [{ key: 'ends_with', label: 'Ends with', value: permissionCallTail(shown), editable: false }],
      attachments: [],
      warning: RULE_TEXT.warning,
      primary_label: 'Allow once',
      kill_label: 'Deny',
      allow_edit: false,
      allow_revise: false,
      // a send kind: approved in the app only, never from a notification
      risk: kind ? ('high' as const) : ('low' as const),
      origin: 'background' as const,
      payload: {
        v: 1,
        action_rule: { rule: c.rule, key, kind, ...(c.thread ? { session: true } : {}) } satisfies RulePayload,
      },
      payload_hash: `sha256:${'0'.repeat(64)}`,
      state: 'pending' as const,
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + RULE_CARD_EXPIRY_MS).toISOString(),
    }
    const parsed = Card.safeParse(candidate)
    if (!parsed.success) return `bad card (${parsed.error.issues[0]?.path.join('.')})`
    const card: CardT = parsed.data
    const issues = validateCard(card)
    if (issues.length) return `bad card (${issues.join(', ')})`
    card.payload_hash = payloadHash(bindingFrom(card))
    return card
  }

  /**
   * The owner answered (inbound checked his signature and moved the ledger). The ONLY place an approval is made from a tap.
   * `always`: his signed "Always allow <kind>" tap (card.resolve only, never a notification).
   */
  async onResolved(row: LedgerRow, action: 'primary' | 'kill' | 'revise', always: boolean): Promise<void> {
    const { ctx } = this
    const p = payloadOf(row)
    if (!p) return
    if (action !== 'primary') {
      if (this.cards.get(p.key) === row.id) this.forget(p.key, { decision: 'deny', reason: 'owner' })
      return
    }
    // an approval only for a card this process raised: one from before a restart is ended in words (recover)
    if (this.cards.get(p.key) !== row.id) return this.end(row, false, RULE_TEXT.used)
    const until = ctx.clock.now() + RULE_APPROVAL_MS
    this.approvals.set(p.key, until)
    ctx.log.info('action rule: allowed once by the owner', { rule: p.rule })
    // The asker hears the answer first: recording "always" waits on a config sync and a notice, which can take many seconds.
    const late = !this.waiters.get(p.key)?.size
    this.forget(p.key, { decision: 'allow', reason: 'owner' })
    if (late) {
      // approve stopped listening. Only the proven asker can take the one use, still by the exact call key.
      // Never put arbitrary rule text in a trusted notice. The wake file needs a plain message id.
      const rule = /^[A-Za-z0-9_.-]{1,80}$/.test(p.rule) ? `Rule "${p.rule}"` : 'A rule'
      const note = systemNotification({
        thread: threadRef(ctx, row.thread_id),
        id: `n_${row.id.slice(2)}`,
        ts: new Date(ctx.clock.now()).toISOString(),
        text: `${rule} stopped a call. The owner approved card ${row.id} after you stopped waiting. If still needed, retry only that exact call once before ${new Date(until).toISOString()}. If time ran out or the call is unclear, ask again.`,
      })
      if (p.session) note.meta.for_session = 'thread'
      void ctx.emit(note).catch(() => ctx.log.warn('late approval notice not sent', { card: row.id }))
    }
    if (always && p.kind)
      await addFromOwnerTap(ctx, p.kind, row.thread_id).catch((e) =>
        ctx.log.warn('always allow not recorded', { card: row.id, error: (e as Error).message }),
      )
    await this.end(row, true, RULE_TEXT.allowed)
  }

  /** The card expired or went away: whoever waits on it hears `none`. */
  onCardGone(cardId: string): void {
    for (const [key, id] of this.cards) if (id === cardId) this.forget(key, { decision: 'none', reason: 'expired' })
  }

  /** Once per process: cards from an earlier one can make no approval (it lived in that process). */
  recover(): Promise<void> {
    const { ctx } = this
    for (const r of ctx.ledger.list('pending'))
      if (
        r.actor === 'bridge' &&
        isRuleAskCard(r.binding) &&
        ![...this.cards.values()].includes(r.id) && // a card this process raised is live, not left over
        ctx.ledger.expire(r.id)
      )
        void ctx.transport
          .sendDurable(
            cardUpdateFrame(ctx.clock.now(), { card_id: r.id, state: 'expired', reason: 'bridge_restarted' }),
          )
          .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
    const rows = ctx.ledger
      .list('resolved')
      .filter((r) => r.actor === 'bridge' && isRuleAskCard(r.binding) && r.resolution?.action === 'primary')
    return Promise.all(rows.map((r) => this.end(r, false, RULE_TEXT.used))).then(() => {})
  }

  private async end(row: LedgerRow, ok: boolean, text: string): Promise<void> {
    const { ctx } = this
    ctx.ledger.finish(row.id, ok)
    await ctx.transport
      .sendDurable(
        cardUpdateFrame(ctx.clock.now(), {
          card_id: row.id,
          state: ok ? 'done' : 'failed',
          result: { ok, text, at: new Date(ctx.clock.now()).toISOString() },
        }),
      )
      .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
  }
}
