// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
import type { Options, PermissionMode } from '@anthropic-ai/claude-agent-sdk'

// TODO: Once the runner has canUseTool, apply live model and mode changes, discard the replayed
// local-command echo, and resume the same session at idle for policy changes after background work ends.
interface RuntimePolicy {
  readonly runtimeMode: 'approval-required' | 'auto-accept-edits' | 'auto' | 'full-access'
  readonly interactionMode: 'plan' | 'default'
  readonly approvalPolicy?: 'untrusted' | 'on-failure' | 'on-request' | 'never'
  readonly sandboxPolicy?: {
    readonly type: 'readOnly' | 'workspaceWrite' | 'dangerFullAccess' | 'externalSandbox'
    readonly access?:
      | { readonly type: 'fullAccess' }
      | {
          readonly type: 'restricted'
          readonly includePlatformDefaults?: boolean
          readonly readableRoots?: readonly string[]
        }
    readonly networkAccess?: boolean
  }
}

interface Workspace {
  readonly folders: readonly { readonly name: string; readonly path: string; readonly isGitRepository: boolean }[]
  readonly extraRoots: readonly string[]
}
export const CLAUDE_READ_ONLY_ALLOWED_TOOLS = ['Read', 'Glob', 'Grep'] as const
function permissionModeForClaudeRuntimePolicy(runtimePolicy: RuntimePolicy): PermissionMode {
  if (runtimePolicy.interactionMode === 'plan') {
    return 'plan'
  }
  if (runtimePolicy.approvalPolicy === 'never') {
    switch (runtimePolicy.sandboxPolicy?.type) {
      case 'readOnly':
        return 'dontAsk'
      case 'dangerFullAccess':
      case 'externalSandbox':
        return 'bypassPermissions'
      case 'workspaceWrite':
      case undefined:
        return runtimePolicy.runtimeMode === 'approval-required'
          ? 'dontAsk'
          : runtimePolicy.runtimeMode === 'auto-accept-edits'
            ? 'acceptEdits'
            : 'bypassPermissions'
    }
  }
  if (runtimePolicy.approvalPolicy !== undefined) {
    return 'default'
  }

  switch (runtimePolicy.sandboxPolicy?.type) {
    case 'readOnly':
      return 'dontAsk'
    case 'dangerFullAccess':
      return runtimePolicy.runtimeMode === 'approval-required' ? 'default' : 'bypassPermissions'
    case 'externalSandbox':
    case 'workspaceWrite':
    case undefined:
      break
  }

  switch (runtimePolicy.runtimeMode) {
    case 'approval-required':
      return 'default'
    case 'auto-accept-edits':
      return 'acceptEdits'
    case 'auto':
      return 'auto'
    case 'full-access':
      return 'bypassPermissions'
  }
}

export interface ClaudeRuntimeQueryPolicy {
  readonly permissionMode: PermissionMode
  readonly tools?: readonly string[] | Extract<Options['tools'], { type: 'preset' }>
  readonly allowedTools?: ReadonlyArray<string>
  readonly allowDangerouslySkipPermissions?: true
  readonly installPermissionCallback: boolean
}

interface ClaudeBypassAvailability {
  readonly bypassDisabled: boolean
  readonly autoDisabled: boolean
}

const CLAUDE_BYPASS_FULLY_AVAILABLE: ClaudeBypassAvailability = {
  bypassDisabled: false,
  autoDisabled: false,
}

export function claudeRuntimeQueryPolicyForRuntimePolicy(
  runtimePolicy: RuntimePolicy,
  availability: ClaudeBypassAvailability = CLAUDE_BYPASS_FULLY_AVAILABLE,
): ClaudeRuntimeQueryPolicy {
  const requestedMode = permissionModeForClaudeRuntimePolicy(runtimePolicy)
  const downgraded = requestedMode === 'bypassPermissions' && availability.bypassDisabled
  const permissionMode = downgraded ? (availability.autoDisabled ? 'default' : 'auto') : requestedMode
  const readOnlyTools = runtimePolicy.sandboxPolicy?.type === 'readOnly' ? CLAUDE_READ_ONLY_ALLOWED_TOOLS : undefined
  const allowedTools =
    readOnlyTools !== undefined && runtimePolicy.sandboxPolicy?.access?.type === 'fullAccess'
      ? readOnlyTools
      : undefined
  // acceptEdits approves edits before the callback; the callback must ask for everything else.
  const installPermissionCallback =
    downgraded ||
    (runtimePolicy.approvalPolicy === undefined
      ? runtimePolicy.runtimeMode === 'approval-required' || runtimePolicy.runtimeMode === 'auto-accept-edits'
      : runtimePolicy.approvalPolicy !== 'never')

  if (permissionMode === 'plan') {
    return {
      permissionMode,
      ...(readOnlyTools === undefined ? {} : { tools: readOnlyTools }),
      ...(allowedTools === undefined ? {} : { allowedTools }),
      // Claude routes Plan-mode writes to the callback even in Auto or Full access.
      installPermissionCallback: true,
    }
  }

  return {
    permissionMode,
    ...(readOnlyTools === undefined ? {} : { tools: readOnlyTools }),
    ...(allowedTools === undefined ? {} : { allowedTools }),
    ...(permissionMode === 'bypassPermissions' ? { allowDangerouslySkipPermissions: true } : {}),
    installPermissionCallback,
  }
}

function claudeRuntimeQueryPolicyKey(policy: ClaudeRuntimeQueryPolicy): string {
  return JSON.stringify({
    permissionMode: policy.permissionMode,
    tools: policy.tools,
    allowedTools: policy.allowedTools,
    allowDangerouslySkipPermissions: policy.allowDangerouslySkipPermissions,
    installPermissionCallback: policy.installPermissionCallback,
  })
}

// Live-query reuse must include MCP pre-approvals, which can differ for the same policy key.
export function claudeEffectiveQueryPolicyKey(
  queryPolicy: ClaudeRuntimeQueryPolicy,
  mcpOverrides: {
    readonly allowedTools?: ReadonlyArray<string>
    readonly mcpServers?: Options['mcpServers']
  },
  // Folders are fixed when a query starts, so a changed list needs a new one.
  workspace?: Workspace,
): string {
  return JSON.stringify({
    workspace,
    runtimePolicy: claudeRuntimeQueryPolicyKey({
      ...queryPolicy,
      ...(mcpOverrides.allowedTools === undefined ? {} : { allowedTools: mcpOverrides.allowedTools }),
    }),
    mcpServers: mcpOverrides.mcpServers,
  })
}

export class ClaudeBackgroundWorkBlocksQueryReplacementError extends Error {
  constructor() {
    super(
      'Claude is still running background agents or commands, and this model or setting change would end them. Wait for them to finish, or press Stop, then send the message again.',
    )
    this.name = 'ClaudeBackgroundWorkBlocksQueryReplacementError'
  }
}
