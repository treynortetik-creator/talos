// Taken from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md); decision type is the protocol's SdkApprovalDecisionT
import type { CanUseTool, PermissionResult, PermissionUpdate } from '@anthropic-ai/claude-agent-sdk'
import type { SdkApprovalDecisionT } from '@talos-app/protocol'

export function permissionResultFromDecision(input: {
  readonly toolName: string
  readonly decision: SdkApprovalDecisionT
  readonly toolInput: Record<string, unknown>
  readonly toolUseID: string
  readonly suggestions?: Parameters<CanUseTool>[2]['suggestions']
  readonly feedback?: string
  /** Nobody answered: `feedback` goes to the agent as it is. */
  readonly unanswered?: boolean
  /** Under an administrator's ceiling, T3 Code's mode is the only one; Claude cannot switch it. */
  readonly managedCeiling?: boolean
}): PermissionResult {
  if (input.decision === 'accept' || input.decision === 'acceptForSession') {
    const forSession = input.decision === 'acceptForSession' && input.suggestions?.length !== 0
    return {
      behavior: 'allow',
      updatedInput: input.toolInput,
      toolUseID: input.toolUseID,
      decisionClassification: forSession ? 'user_permanent' : 'user_temporary',
      ...(forSession
        ? {
            updatedPermissions: toSessionPermissionUpdates(
              input.toolName,
              input.managedCeiling === true
                ? input.suggestions?.filter((suggestion) => suggestion.type !== 'setMode')
                : input.suggestions,
            ),
          }
        : {}),
    }
  }

  const feedback = input.feedback?.trim()
  if (input.unanswered && feedback) return { behavior: 'deny', message: feedback, toolUseID: input.toolUseID }
  return {
    behavior: 'deny',
    message: feedback
      ? `The user said no to this version and said:\n${feedback}`
      : input.decision === 'cancel'
        ? 'User cancelled tool execution.'
        : DECLINED_MESSAGE,
    toolUseID: input.toolUseID,
    decisionClassification: 'user_reject',
    ...(input.decision === 'cancel' ? { interrupt: true } : {}),
  }
}

/** A no with nothing said to it. */
export const DECLINED_MESSAGE =
  'The user said no to this action. Do not retry it or ask again, even on a card, unless they bring it up.'

export function toSessionPermissionUpdates(
  toolName: string,
  suggestions: ReadonlyArray<PermissionUpdate> | undefined,
): Array<PermissionUpdate> {
  const updates = (suggestions ?? []).map(
    (suggestion): PermissionUpdate => ({
      ...suggestion,
      destination: 'session',
    }),
  )
  if (updates.length > 0) {
    return updates
  }
  return [
    {
      type: 'addRules',
      rules: [{ toolName }],
      behavior: 'allow',
      destination: 'session',
    },
  ]
}
