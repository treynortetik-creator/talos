// The three callbacks an SDK query is given besides its tool permission: `onUserDialog` (a screen dialog the CLI asks the host to show) and
// `onElicitation` (an MCP server's form), plus the question card for AskUserQuestion that can-use-tool.ts raises. All three go through the
// thread's `ToolAsks.askOwner`, so they share the permission card's path: the same hub socket and proof, a nonce per ask, and a withdraw
// (turn end, park, stop, exit, abort) that takes the card down. Nothing here answers for the owner: no card, no consent.
// Order and answers follow T3 Code's ClaudeAdapterV2 (onUserDialog, onElicitation).
import type { CanUseTool, Options } from '@anthropic-ai/claude-agent-sdk'
import { dialogCancelLine, resumeReturnQuestion, userDialogResult } from './ask-dialog.ts'
import { claudeMcpElicitationAcceptance, elicitationRefusalLine, elicitationResult } from './ask-elicitation.ts'
import { canUseToolFor, type ToolAsks } from './can-use-tool.ts'

// the runner takes all its ask pieces from here (it has no room for another import line)
export { type ToolAsks, withoutCanUseToolShadowedWarning } from './can-use-tool.ts'

type Wired = Pick<Options, 'canUseTool' | 'onUserDialog' | 'onElicitation' | 'supportedDialogKinds'>

/** The dialog kinds the owner can answer here: the CLI emits no other kind to this query. */
export const SUPPORTED_DIALOG_KINDS = ['resume_return']

export function askCallbacks(
  asks: ToolAsks,
  live: () => boolean,
  auditEvent: (event: string, fields: Record<string, string>) => void,
  thread: string,
): Wired {
  const audit = (line: string) => auditEvent('sdk_ask_note', { thread, line })
  const canUseTool: CanUseTool = canUseToolFor(asks, live)
  return {
    canUseTool,
    supportedDialogKinds: SUPPORTED_DIALOG_KINDS,
    onUserDialog: async (request, { signal, requestId }) => {
      if (request.dialogKind !== 'resume_return') {
        audit(dialogCancelLine(request.dialogKind))
        return userDialogResult({ dialogKind: request.dialogKind })
      }
      if (!live() || !asks.active()) {
        // not silent: nothing could be asked, so the CLI applies the dialog's own default
        audit('Cancelled a resume dialog: no turn was running to ask in.')
        return { behavior: 'cancelled' }
      }
      const question = resumeReturnQuestion(request.payload)
      // the key never equals a tool use id: the dialog may belong to a tool call whose own ask is open
      const got = await asks.askOwner(
        {
          toolUseID: `dialog:${requestId}`,
          toolName: 'AskUserQuestion',
          toolInput: { dialog: request.dialogKind },
          kind: 'question',
          questions: [question],
        },
        signal,
      )
      if (signal.aborted || got === null || got.decision !== 'accept' || got.answers === undefined)
        return { behavior: 'cancelled' }
      // The SDK accepts only one of the choices offered on the resume card.
      const chosen = got.answers[question.id]
      if (typeof chosen !== 'string' || !question.options.some((o) => o.label === chosen)) {
        audit('Cancelled a resume dialog: the answer was not one of its choices.')
        return { behavior: 'cancelled' }
      }
      return userDialogResult({ dialogKind: request.dialogKind, payload: request.payload, answers: got.answers })
    },
    onElicitation: async (request, { signal, requestId }) => {
      if (signal.aborted) return { action: 'cancel' }
      const form = {
        serverName: request.serverName,
        message: request.message,
        mode: request.mode ?? 'form',
        ...(request.url !== undefined ? { url: request.url } : {}),
        ...(request.elicitationId !== undefined ? { elicitationId: request.elicitationId } : {}),
        ...(request.requestedSchema !== undefined ? { requestedSchema: request.requestedSchema } : {}),
      } as const
      const acceptance = claudeMcpElicitationAcceptance(form)
      if (acceptance === undefined || !live() || !asks.active()) {
        // no card was shown, so the owner made no choice: "cancel", never "decline" (MCP keeps that for an explicit no)
        audit(
          acceptance === undefined
            ? elicitationRefusalLine(form)
            : 'Cancelled an MCP form: no turn was running to ask in.',
        )
        return { action: 'cancel' }
      }
      const got = await asks.askOwner(
        {
          toolUseID: `elicitation:${requestId}`,
          toolName: `MCP form from ${form.serverName}`.slice(0, 200),
          toolInput: { message: form.message },
          kind: 'elicitation',
          elicitation: form,
        },
        signal,
      )
      // null is never returned to the SDK (it reads as answered out of band)
      if (got === null) return { action: 'cancel' }
      return elicitationResult(got.decision, acceptance)
    },
  }
}
