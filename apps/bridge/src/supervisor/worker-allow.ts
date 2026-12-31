// The "Always allow" tool rules in a thread worker's settings file (permissions.allow), and the check that the finished file carries exactly
// the rules it should: the state file's own two (worker-spec.ts addThreadState) and the thread's stored rules, nothing else. The rules
// are Claude Code's own rule strings, so Claude Code's engine alone decides which call they cover (always-allow-tools.ts).

import { lockedAlwaysRules } from '../guards/os-sandbox-folder.ts'
import { stateRuleSpot } from './thread-state-seed.ts'
import { hookSharedState } from './worker-hook.ts'
import { fileRules, spellings, withGuards } from './worker-policy.ts'
import type { WorkerInputs } from './worker-spec.ts'

type Json = Record<string, unknown>

/**
 * The rules that let a thread session working in a folder of its own edit the shared memory in the agent folder without a card: the
 * wiki notes, the learnings and the daily logs (`memory/YYYY-MM-DD.md`). Built like the state file's rules (as given and as it really
 * is; a folder name with a rule metacharacter gets none and the session asks). Nothing is listed for `memory/STATE.md`, `memory/dream/`
 * or `memory/personal/`: they stay unlisted, so the owner's card still decides them.
 */
export function sharedMemoryAllowRules(agentDir: string): string[] {
  const forms = spellings(agentDir.length > 1 ? agentDir.replace(/\/+$/, '') : agentDir)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
    .filter((f) => f.startsWith('/') && !/[*?[\]{}()!\\"'`\0-\x1f\x7f]/.test(f))
  return forms.flatMap((f) => [`wiki/**`, `.learnings/**`, `memory/????-??-??.md`].map((t) => `Edit(/${f}/${t})`))
}

/** The shared-memory Edit rules a session in a folder of its own carries (none in the agent folder, which loads Main's settings, and none for a project). */
export const ownFolderMemoryRules = (i: Pick<WorkerInputs, 'cwd' | 'agentDir' | 'memory' | 'project'>): string[] =>
  i.memory !== false && !i.project && i.cwd !== null ? sharedMemoryAllowRules(i.agentDir) : []

/**
 * The worker's channel tools (the talos-app MCP server's inbox read and reply), the plan, the tools that only ask, note or show, and the
 * read-only Help lookup (`talos_help`, which must never wait on a card; the SDK Main gets these rules too): exactly these, never the
 * server's other tools.
 * Without an allow rule a headless session has nobody to ask and the call is refused, so the session ends its turn without ever
 * picking up the message (a real run, 2026-12). Claude Code's own rule strings, as for every other rule here.
 */
export const CHANNEL_TOOLS: readonly string[] = [
  'mcp__talos-app__read_inbound',
  'mcp__talos-app__reply',
  'mcp__talos-app__no_answer',
  'mcp__talos-app__talos_help',
  // the plan the owner sees above the message box: a note that approves, sends and changes nothing else (tools/job-steps.ts)
  'mcp__talos-app__job_steps',
  // they only ask the owner, or show or note something in Talos: a card before a card would ask twice
  'mcp__talos-app__card',
  'mcp__talos-app__card_result',
  'mcp__talos-app__set_status',
  'mcp__talos-app__wake_me',
  // a page only the owner's devices open, and the link to it, which asks with its own card (page-share.ts)
  'mcp__talos-app__publish_page',
  'mcp__talos-app__share_page',
]
/** What ChatGPT may call: the messages and Help. Not the plan, because its program reports one of its own (step-jobs/own-plan.ts). */
export const CHATGPT_TOOLS: readonly string[] = [
  'mcp__talos-app__read_inbound',
  'mcp__talos-app__reply',
  'mcp__talos-app__no_answer',
  'mcp__talos-app__talos_help',
]
/** What Gemini and Grok may call: the same and the plan. A list of its own: what Claude gets in CHANNEL_TOOLS is not theirs by itself. */
export const OTHER_AGENT_TOOLS: readonly string[] = [...CHATGPT_TOOLS, 'mcp__talos-app__job_steps']

/** `fleet_send`, pre-allowed for the fleet lead thread only: a non-bypass lead with no phone in reach would otherwise wait on a card nobody sees. */
export const FLEET_SEND_TOOL = 'mcp__talos-app__fleet_send'
export const FLEET_STATUS_TOOL = 'mcp__talos-app__fleet_status'
export const fleetToolsFor = (i: { fleetLead?: boolean | undefined }): string[] =>
  i.fleetLead === true ? [FLEET_SEND_TOOL, FLEET_STATUS_TOOL] : []

/** What a project may look up is the owner's switch (tools/memory-lookup.ts), so it never waits on a card either. */
export const LOOKUP_TOOL = 'mcp__talos-app__memory_lookup'
/** What a project may call without a card: that lookup, and the search of its own chat (a thread's session finds only its own messages). */
export const PROJECT_TOOLS: readonly string[] = [LOOKUP_TOOL, 'mcp__talos-app__search_messages']

/** What a worker's `permissions.allow` is to hold: the channel tools, the thread-state file's rules (when that hook is registered) and the thread's stored rules. */
export function workerAllowRules(
  i: Pick<
    WorkerInputs,
    | 'permissionHook'
    | 'agentDir'
    | 'cwd'
    | 'threadId'
    | 'alwaysAllow'
    | 'osSandbox'
    | 'fleetLead'
    | 'memory'
    | 'project'
    | 'stateFence'
  >,
): string[] {
  const spot =
    i.memory !== false && i.permissionHook.state
      ? stateRuleSpot(i.cwd, i.agentDir, i.threadId, hookSharedState(i.permissionHook.state), i.stateFence)
      : null
  const state = spot ? fileRules(spot.root, spot.rel, '') : []
  // a session in a folder of its own writes the shared memory in the agent folder; one in the agent folder loads Main's settings
  const memory = ownFolderMemoryRules(i)
  return [
    ...new Set([
      ...CHANNEL_TOOLS,
      ...fleetToolsFor(i),
      ...(i.project ? PROJECT_TOOLS : []),
      ...state,
      ...memory,
      ...lockedAlwaysRules(i.alwaysAllow ?? [], !!i.osSandbox),
    ]),
  ]
}

/** `perms.allow` with the worker's channel tools, the shared-memory rules (a folder of its own) and the stored Always allow rules, filtered by the extra lock, added (a union); a reason when `allow` is not a list of rules. */
export function addAlwaysAllow(
  perms: Json,
  i: Pick<WorkerInputs, 'cwd' | 'agentDir' | 'alwaysAllow' | 'osSandbox' | 'fleetLead' | 'memory' | 'project'>,
): string | null {
  const rules = [
    ...CHANNEL_TOOLS,
    ...fleetToolsFor(i),
    ...(i.project ? PROJECT_TOOLS : []),
    ...ownFolderMemoryRules(i),
    ...lockedAlwaysRules(i.alwaysAllow ?? [], !!i.osSandbox),
  ]
  if (rules.length === 0) return null
  const had = perms.allow
  if (had !== undefined && (!Array.isArray(had) || !had.every((r) => typeof r === 'string')))
    return 'the settings permissions.allow is not a list of rules'
  perms.allow = [...new Set([...((had as string[] | undefined) ?? []), ...rules])]
  return null
}

/** The allow rules the owner's installed guards file carries (they ride in every session's settings as they are); none when it has none or cannot be read. */
export function guardsAllowRules(talosHome: string): string[] {
  const allow = (withGuards({}, talosHome)?.permissions as Json | undefined)?.allow
  return Array.isArray(allow) ? allow.filter((r): r is string => typeof r === 'string') : []
}

/** Why the settings' `permissions.allow` is not exactly `expected` (as a set); null when it is. */
export function allowProblem(settings: Json, expected: readonly string[]): string | null {
  const perms = settings.permissions as Json | undefined
  const have = perms?.allow
  if (have !== undefined && (!Array.isArray(have) || !have.every((r) => typeof r === 'string')))
    return 'permissions.allow is not a list of rules'
  const got = new Set((have as string[] | undefined) ?? [])
  const want = new Set(expected)
  const extra = [...got].filter((r) => !want.has(r))
  if (extra.length > 0) return `permissions.allow carries a rule the supervisor did not write: ${extra[0]}`
  const lost = [...want].filter((r) => !got.has(r))
  if (lost.length > 0) return `permissions.allow lost a rule the supervisor wrote: ${lost[0]}`
  return null
}
