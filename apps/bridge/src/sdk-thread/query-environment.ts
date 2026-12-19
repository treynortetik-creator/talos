// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
// The CLI's own switch for the MCP connect at boot. Talos sets it to '0' on a resume (below); it is not a Talos switch, so it has no
// flags.json entry. blocksOnMcpConnect reads the environment Talos built for the CLI, never the owner's.
const MCP_NONBLOCKING = 'MCP_CONNECTION_NONBLOCKING'

/** True when this environment makes the CLI wait for every MCP server before it answers initialize (mcp-stall.ts). */
export function blocksOnMcpConnect(env: Record<string, string | undefined> | undefined): boolean {
  return env?.[MCP_NONBLOCKING] === '0'
}

// Explicit child environment settings take precedence over the session defaults.
export function claudeQueryEnvironment(
  environment: NodeJS.ProcessEnv,
  delegatedChild: boolean,
  subagentPromptCacheTtl: '5m' | '1h' | undefined,
  resume = false,
): NodeJS.ProcessEnv {
  const promptCacheTtl =
    delegatedChild && subagentPromptCacheTtl !== undefined && environment.CLAUDE_CODE_PROMPT_CACHE_TTL === undefined
      ? subagentPromptCacheTtl
      : undefined
  const blockingMcpConnect = resume && environment[MCP_NONBLOCKING] === undefined
  if (promptCacheTtl === undefined && !blockingMcpConnect) {
    return environment
  }
  return {
    ...environment,
    ...(promptCacheTtl === undefined ? {} : { CLAUDE_CODE_PROMPT_CACHE_TTL: promptCacheTtl }),
    ...(blockingMcpConnect ? { [MCP_NONBLOCKING]: '0' } : {}),
  }
}

// Claude Code's auto tool search sends every MCP schema in full while they fit under a share of the
// context window, including on large-context models. auto:0 already means on and auto:100 off.
export function claudeToolSearchOverride(value: string | undefined): 'true' | undefined {
  if (value === undefined) return undefined
  if (value === 'auto') return 'true'
  if (!value.startsWith('auto:')) return undefined
  const percent = parseClaudeInteger(value.slice('auto:'.length))
  // Claude Code treats an unparsable auto:N as auto, and clamps N to 0..100.
  if (Number.isNaN(percent)) return 'true'
  const clamped = Math.min(100, Math.max(0, percent))
  return clamped > 0 && clamped < 100 ? 'true' : undefined
}

// Claude Code 2.1.310's integer parsing for auto:N. Scientific notation counts only when it is an
// integer, grouped digits (1_000, 1,000, or 1 000) are joined, and anything else uses parseInt.
const CLAUDE_SCIENTIFIC_INTEGER = /^[+-]?(\d+(\.\d*)?|\.\d+)[eE][+-]?\d+$/
const CLAUDE_GROUPED_INTEGER = /^[+-]?\d{1,3}([_,\u00A0\u202F ])\d{3}(?:\1\d{3})*$/
function parseClaudeInteger(text: string): number {
  const value = text.trim()
  if (value.length <= 32 && CLAUDE_SCIENTIFIC_INTEGER.test(value)) {
    const number = Number(value)
    return Number.isInteger(number) ? number : Number.NaN
  }
  if (value.length <= 32 && CLAUDE_GROUPED_INTEGER.test(value)) {
    return Number.parseInt(value.replace(/[_,\u00A0\u202F ]/g, ''), 10)
  }
  return Number.parseInt(value, 10)
}

const CLAUDE_CAN_USE_TOOL_SHADOWED_WARNING = 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED'

// Suppress this synchronous warning only while constructing a query with canUseTool.
export function withoutClaudeCanUseToolShadowedWarning<A>(run: () => A): A {
  const emitWarning = process.emitWarning
  process.emitWarning = function (this: NodeJS.Process, ...args: Parameters<typeof emitWarning>) {
    const [, options] = args
    if (typeof options === 'object' && options !== null && options.code === CLAUDE_CAN_USE_TOOL_SHADOWED_WARNING) {
      return
    }
    return Reflect.apply(emitWarning, this, args)
  } as typeof emitWarning
  try {
    return run()
  } finally {
    process.emitWarning = emitWarning
  }
}
