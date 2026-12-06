// Ported from T3 Code (MIT) apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts @ a22a4f9bba
import { stripVTControlCharacters } from 'node:util'
import type { SdkApprovalDecisionT, SdkPermissionAskT } from '@talos-app/protocol'

const isRecord = (input: unknown): input is Record<string, unknown> =>
  typeof input === 'object' && input !== null && !Array.isArray(input)

function firstStringInputField(input: unknown, keys: readonly string[]): string | undefined {
  if (!isRecord(input)) return undefined
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

function jsonStringifyForTool(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return '[unserializable input]'
  }
}

function withoutTrailingHighSurrogate(text: string): string {
  const last = text.charCodeAt(text.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text
}

export function summarizeToolRequest(toolName: string, input: unknown): string {
  const command = firstStringInputField(input, ['command', 'cmd', 'script'])
  if (command !== undefined) return `${toolName}: ${withoutTrailingHighSurrogate(command.slice(0, 400))}`
  const path = firstStringInputField(input, ['file_path', 'path', 'filename', 'fileName'])
  if (path !== undefined) return `${toolName}: ${withoutTrailingHighSurrogate(path.slice(0, 400))}`
  const serialized = jsonStringifyForTool(input)
  return serialized.length <= 400
    ? `${toolName}: ${serialized}`
    : `${toolName}: ${withoutTrailingHighSurrogate(serialized.slice(0, 397))}...`
}

export function approvalPrompt(ask: SdkPermissionAskT): string {
  return (
    firstStringInputField(ask.input, ['command']) ||
    ask.title?.trim() ||
    ask.description?.trim() ||
    stripVTControlCharacters(ask.decisionReason ?? '').trim() ||
    summarizeToolRequest(ask.tool ?? 'Tool request', ask.input)
  )
}

type ApprovalOption = { decision: SdkApprovalDecisionT; label: string; default?: true }

const NO_STANDING_GRANT_OPTIONS: readonly ApprovalOption[] = [
  { decision: 'decline', label: 'Decline' },
  { decision: 'accept', label: 'Approve' },
]
const SESSION_GRANT_OPTION: ApprovalOption = { decision: 'acceptForSession', label: 'Always allow this session' }

export function approvalPresentation(input: {
  readonly permissionMode: string
  readonly prompt: string
  readonly ask: SdkPermissionAskT
}): {
  reason?: string
  fullAccessOverride?: 'provider_check' | 'ask_rule'
  options?: readonly ApprovalOption[]
} {
  const { ask } = input
  // The reason can carry terminal escapes from the CLI's own prompt renderer.
  const reason = stripVTControlCharacters(ask.decisionReason ?? '').trim()
  // Bypass auto-allows everything it can, so any ask that still reaches the callback is one bypass refused.
  const fullAccessOverride =
    input.permissionMode !== 'bypassPermissions'
      ? undefined
      : ask.matchedAskRule === undefined
        ? 'provider_check'
        : 'ask_rule'
  const options = ask.defaultToNo
    ? [
        ...NO_STANDING_GRANT_OPTIONS.map(
          (option): ApprovalOption => (option.decision === 'decline' ? { ...option, default: true } : option),
        ),
        ...(ask.suppressAlwaysAllowRule ? [] : [SESSION_GRANT_OPTION]),
      ]
    : ask.suppressAlwaysAllowRule
      ? NO_STANDING_GRANT_OPTIONS
      : undefined
  return {
    ...(reason === '' || reason === input.prompt ? {} : { reason }),
    ...(fullAccessOverride === undefined ? {} : { fullAccessOverride }),
    ...(options === undefined ? {} : { options }),
  }
}

const SENSITIVE_PATH = /(?:~|\/(?:home|Users|var\/home)\/[^/\s]+|\/root)\/\.(?:claude|ssh)(?=$|[/\s"'*):])/u
const SHELL_TOOL = /^(?:bash|shell|sh|zsh|fish|powershell|pwsh|cmd(?:\.exe)?)$/iu
const SUGGESTION_WARNING = 'This changes a shell rule, a protected home folder, or the permission mode.'
const UNKNOWN_UPDATE = 'Apply a permission update for this session'

function describeRules(update: Record<string, unknown>, type: 'addRules' | 'replaceRules' | 'removeRules') {
  const rules = Array.isArray(update.rules) ? update.rules.filter(isRecord) : []
  const verb = update.behavior === 'allow' ? 'Allow' : update.behavior === 'deny' ? 'Deny' : 'Ask before'
  const names: string[] = []
  let warn = false
  for (const rule of rules) {
    if (typeof rule.toolName !== 'string' || rule.toolName.trim() === '') continue
    const tool = stripVTControlCharacters(rule.toolName).trim()
    const content = typeof rule.ruleContent === 'string' ? stripVTControlCharacters(rule.ruleContent).trim() : ''
    warn ||= SHELL_TOOL.test(tool) || SENSITIVE_PATH.test(content)
    names.push(content ? `${tool}(${content})` : tool)
  }
  const rulesText = `${verb} ${names.join(', ')}`
  const line =
    type === 'replaceRules'
      ? `Replace rules for this session${names.length ? `: ${rulesText}` : ''}`
      : type === 'removeRules'
        ? `Remove rules for this session${names.length ? `: ${rulesText}` : ''}`
        : names.length
          ? `${rulesText} for this session`
          : UNKNOWN_UPDATE
  return { line, warn }
}

/** Describe the SDK's suggested changes without filtering or changing the updates. */
export function describeSuggestions(suggestions?: readonly unknown[]): { lines: string[]; warning?: string } {
  const lines: string[] = []
  let warning = false
  for (const update of suggestions ?? []) {
    if (!isRecord(update)) {
      lines.push(UNKNOWN_UPDATE)
      continue
    }
    switch (update.type) {
      case 'addRules':
      case 'replaceRules':
      case 'removeRules': {
        const { line, warn } = describeRules(update, update.type)
        lines.push(line)
        warning ||= warn
        break
      }
      case 'setMode':
        lines.push(
          typeof update.mode === 'string'
            ? `Switch to ${stripVTControlCharacters(update.mode)} mode`
            : 'Switch permission mode',
        )
        warning = true
        break
      case 'addDirectories':
      case 'removeDirectories': {
        const folders = Array.isArray(update.directories)
          ? update.directories.filter((v): v is string => typeof v === 'string').map(stripVTControlCharacters)
          : []
        const verb = update.type === 'addDirectories' ? 'Add' : 'Remove'
        lines.push(
          folders.length ? `${verb} folder${folders.length === 1 ? '' : 's'} ${folders.join(', ')}` : UNKNOWN_UPDATE,
        )
        warning ||= folders.some((folder) => SENSITIVE_PATH.test(folder))
        break
      }
      default:
        lines.push(UNKNOWN_UPDATE)
    }
  }
  return { lines, ...(warning ? { warning: SUGGESTION_WARNING } : {}) }
}
