// Ported from t3code apps/server/src/orchestration-v2/CommandPolicy.ts (isSlashCommand from packages/shared/src/composerTrigger.ts), commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md).
// How a message that is a slash command is dispatched. The logic, names and order are T3's; the Effect plumbing and the contract types
// are swapped for the small structural types below (the part of T3's thread projection these functions read).
// What is left out of T3's file: the fork, rollback, goal and capability-check parts, which Talos has no use for here.

export type ChatAttachment = unknown

export type MessageDispatchMode =
  | { readonly type: 'start_immediately' }
  | { readonly type: 'queue_after_active' }
  | { readonly type: 'steer_active'; readonly targetRunId: string }
  | { readonly type: 'restart_active'; readonly targetRunId: string }

export type DeliveryIntent = 'auto' | 'steer' | 'restart'

export type TurnCapabilities = {
  readonly supportsActiveSteering: boolean
  readonly supportsQueuedMessages: boolean
  readonly supportsInterrupt: boolean
  readonly supportsSteeringByInterruptRestart: boolean
}

export type Run = {
  readonly id: string
  readonly status: 'preparing' | 'starting' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | string
  readonly providerThreadId: string
  readonly activeAttemptId: string
  readonly userMessageId: string
}

/** The part of T3's thread projection the dispatch rules read. */
export type ThreadProjection = {
  readonly runs: ReadonlyArray<Run>
  readonly messages: ReadonlyArray<{
    readonly id: string
    readonly text: string
    readonly attachments: ReadonlyArray<ChatAttachment>
  }>
  readonly providerThreads: ReadonlyArray<{ readonly id: string; readonly providerSessionId: string | null }>
  readonly providerSessions: ReadonlyArray<{
    readonly id: string
    readonly capabilities: { readonly turns: TurnCapabilities }
  }>
  readonly providerTurns: ReadonlyArray<{ readonly runAttemptId: string; readonly status: string }>
}

/** A message that only invokes a slash command, such as `/context all`, not a path like `/src/a.ts`. */
export function isSlashCommand(message: {
  readonly text: string
  readonly attachments: ReadonlyArray<unknown>
}): boolean {
  return message.attachments.length === 0 && /^\/[\w:-]+(?:\s|$)/u.test(message.text.trim())
}

/**
 * A message that signs a provider account out at turn start, as `providerAuthLogout` does.
 * With attachments the same text is an ordinary prompt.
 */
export function isProviderSignOutPrompt(message: {
  readonly text: string
  readonly attachments: ReadonlyArray<ChatAttachment>
}): boolean {
  return message.attachments.length === 0 && message.text.trim().toLowerCase() === '/logout'
}

export function isNativeMaintenanceCommand(message: {
  readonly text: string
  readonly attachments: ReadonlyArray<ChatAttachment>
}): boolean {
  return message.attachments.length === 0 && ['/compact', '/logout'].includes(message.text.trim().toLowerCase())
}

export function resolveMessageDispatch(
  projection: ThreadProjection,
  message: {
    readonly dispatchMode: MessageDispatchMode
    readonly deliveryIntent?: DeliveryIntent | undefined
    readonly text: string
    readonly attachments: ReadonlyArray<ChatAttachment>
  },
): MessageDispatchMode {
  const mode = resolveMessageDispatchIntent(projection, message.dispatchMode, message.deliveryIntent)
  // A provider runs a steered command in place of the turn's task, so commands wait.
  return mode.type === 'steer_active' && isSlashCommand(message) ? { type: 'queue_after_active' } : mode
}

/** How a message joins active work when it is free to steer. */
export function resolveMessageDispatchIntent(
  projection: ThreadProjection,
  requestedMode: MessageDispatchMode,
  deliveryIntent?: DeliveryIntent,
): MessageDispatchMode {
  const mode = resolveDeliveryIntent(projection, requestedMode, deliveryIntent)
  if (mode.type !== 'steer_active') return mode
  // Compaction and sign-out cannot accept steers; queue follow-ups.
  const target = projection.runs.find((run) => run.id === mode.targetRunId)
  const targetMessage = projection.messages.find((message) => message.id === target?.userMessageId)
  if (targetMessage !== undefined && isNativeMaintenanceCommand(targetMessage)) {
    return { type: 'queue_after_active' }
  }
  // A provider that can neither steer nor restart its turn takes the message after the turn.
  const turns = target === undefined || !isActiveRun(target) ? undefined : providerTurnCapabilities(projection, target)
  return turns !== undefined && !turns.supportsActiveSteering && providerSwitchWaitsForTurn(turns)
    ? { type: 'queue_after_active' }
    : mode
}

/** A run that still owns the thread's provider turn. */
export function isActiveRun(run: Run): boolean {
  return run.status === 'preparing' || run.status === 'starting' || run.status === 'running' || run.status === 'waiting'
}

/** A provider that cannot restart its turn for new input runs a provider switch after the turn. */
export function providerSwitchWaitsForTurn(turns: TurnCapabilities): boolean {
  return turns.supportsQueuedMessages && !(turns.supportsInterrupt && turns.supportsSteeringByInterruptRestart)
}

export function providerTurnCapabilities(projection: ThreadProjection, run: Run): TurnCapabilities | undefined {
  const providerThread = projection.providerThreads.find((candidate) => candidate.id === run.providerThreadId)
  const providerSession =
    providerThread?.providerSessionId == null
      ? undefined
      : projection.providerSessions.find((candidate) => candidate.id === providerThread.providerSessionId)
  return providerSession?.capabilities.turns
}

function resolveDeliveryIntent(
  projection: ThreadProjection,
  requestedMode: MessageDispatchMode,
  deliveryIntent?: DeliveryIntent,
): MessageDispatchMode {
  if (deliveryIntent === undefined) return requestedMode

  const activeRun = projection.runs.findLast(isActiveRun)
  if (activeRun === undefined) return { type: 'start_immediately' }
  if (deliveryIntent === 'steer') {
    return { type: 'steer_active', targetRunId: activeRun.id }
  }
  if (deliveryIntent === 'restart') {
    return { type: 'restart_active', targetRunId: activeRun.id }
  }
  // A run can be active before its provider turn starts or after it finishes.
  // Queue automatic input in those gaps so steering cannot reject the message.
  if (
    activeRun.status === 'preparing' ||
    activeRun.status === 'starting' ||
    !projection.providerTurns.some(
      (turn) => turn.runAttemptId === activeRun.activeAttemptId && turn.status === 'running',
    )
  ) {
    return { type: 'queue_after_active' }
  }

  const capabilities = providerTurnCapabilities(projection, activeRun)
  if (capabilities?.supportsActiveSteering === true) {
    return { type: 'steer_active', targetRunId: activeRun.id }
  }
  if (capabilities?.supportsQueuedMessages === true) {
    return { type: 'queue_after_active' }
  }
  if (capabilities?.supportsSteeringByInterruptRestart === true) {
    return { type: 'restart_active', targetRunId: activeRun.id }
  }
  return { type: 'queue_after_active' }
}
