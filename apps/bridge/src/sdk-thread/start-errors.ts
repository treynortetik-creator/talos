// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
// Only known startup failures have a retry policy. The SDK's raw stderr can contain private output.
abstract class ClaudeStartError extends Error {
  abstract readonly retry: boolean
  constructor(line: string, cause?: unknown) {
    super(line.replace(/[\r\n]+/g, ' '), { cause })
    this.name = new.target.name
  }
}

export class ClaudeCodeRootRefusalError extends ClaudeStartError {
  readonly retry = false
  constructor(cause: unknown) {
    super(
      'Claude cannot start with these permissions as root. Run it as a regular user, then send the message again.',
      cause,
    )
  }
}

export class ClaudeCodeStartupExitError extends ClaudeStartError {
  readonly retry = true
  constructor(
    readonly status: string,
    readonly guidance: string,
    cause: unknown,
  ) {
    super(`${status} before it started. ${guidance}`, cause)
  }
}

/** `--resume` of a session the child's config folder does not hold: retrying cannot change that (#1811). */
export class ClaudeResumeMissingError extends ClaudeStartError {
  readonly retry = false
  constructor(cause: unknown) {
    super(
      'Main could not resume this conversation under the SDK: it is not in the Claude config folder the SDK uses.',
      cause,
    )
  }
}

const NO_CONVERSATION = 'No conversation found with session ID'
const ROOT_REFUSAL = '--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons'
const EXIT_CLASSES: ReadonlySet<unknown> = new Set(['process_killed_by_signal', 'process_exited_nonzero'])

// TODO: Feed startup failures here before the first answer. Post one needs-you line for permanent errors and use crash backoff for retryable ones.
export function classifyClaudeStartError(
  cause: unknown,
  stderrTail: string,
  answered: boolean,
): ClaudeStartError | undefined {
  if (answered) return undefined
  if (cause instanceof ClaudeStartError) return cause
  if (stderrTail.includes(ROOT_REFUSAL)) return new ClaudeCodeRootRefusalError(cause)
  if (stderrTail.includes(NO_CONVERSATION) || (cause instanceof Error && cause.message.includes(NO_CONVERSATION)))
    return new ClaudeResumeMissingError(cause)
  if (typeof cause !== 'object' || cause === null) return undefined
  const { errorClass, telemetryMessage } = cause as Record<string, unknown>
  if (!EXIT_CLASSES.has(errorClass) || typeof telemetryMessage !== 'string') return undefined
  const guidance = /\bEPERM\b|Operation not permitted/u.test(stderrTail)
    ? 'Check that Claude has access to the thread’s folder.'
    : 'Check the bridge logs for details.'
  return new ClaudeCodeStartupExitError(telemetryMessage, guidance, cause)
}
