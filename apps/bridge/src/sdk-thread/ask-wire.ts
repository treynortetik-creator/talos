// The three callbacks an SDK query is given besides its tool permission: `onUserDialog` (a screen dialog the CLI asks the host to show) and
// `onElicitation` (an MCP server's form), plus the question card for AskUserQuestion that can-use-tool.ts raises. The question and the form go through the
// thread's `ToolAsks.askOwner`, so they share the permission card's path: the same hub socket and proof, a nonce per ask, and a withdraw
// (turn end, park, stop, exit, abort) that takes the card down. Nothing here answers for the owner: no card, no consent (the resume dialog is no consent, only a choice of how to read).
// Order and answers follow T3 Code's ClaudeAdapterV2 (onUserDialog, onElicitation).
import { stripVTControlCharacters } from 'node:util'
import type { CanUseTool, Options } from '@anthropic-ai/claude-agent-sdk'
import { clipUnits } from '@talos-app/protocol'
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
    onUserDialog: async (request) => {
      if (request.dialogKind !== 'resume_return') {
        const kind = clipUnits(stripVTControlCharacters(request.dialogKind).replace(/\s+/gu, ' ').trim(), 64)
        audit(`Cancelled unsupported dialog ${kind || '(unnamed)'}.`)
        return { behavior: 'cancelled' }
      }
      // A long-parked thread is read whole, as with "Keep full history": no question about tokens holds up the first message back.
      return { behavior: 'completed', result: 'continue' }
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
