// A model can write a file and its "Done" in one step: the reply is then worded before anybody said yes to the file. So the reply tool
// waits while a call before it in the step waits for the owner, and does not go out when that call got no yes (a Deny, a Stop, no
// answer): the agent hears why and answers anew. A reply that stands before the call goes out at once. For Main and the SDK threads.
// The same hook also says in which folder each call starts (no-card.ts): a `cd` stays in Main, so its own folder is only where it began.
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import type { ToolAsks } from './can-use-tool.ts'
import { REPLY_TOOL } from './live-reply.ts'

export const REPLY_NOT_SENT =
  'Not sent: you wrote this reply together with a call that was then not allowed, so the call did not run. Read what came back for that call, then reply again with what is true now.'
/** Longer than any card stays open (permission/relay-types.ts HOOK_MAX_WAIT_MS): a wait that is cut would let the reply out. */
const WAIT_S = 86_400

export function withReplyHold(options: Options, asks: ToolAsks, live: () => boolean): Options {
  return {
    ...options,
    hooks: {
      ...options.hooks,
      PreToolUse: [
        ...(options.hooks?.PreToolUse ?? []),
        {
          hooks: [
            async (input, toolUseID) => {
              if (live() && toolUseID !== undefined && input.hook_event_name === 'PreToolUse')
                asks.noteFolder(toolUseID, input.cwd)
              return {}
            },
          ],
        },
        {
          matcher: REPLY_TOOL,
          timeout: WAIT_S,
          hooks: [
            async (input, toolUseID) => {
              if (!live() || toolUseID === undefined || input.hook_event_name !== 'PreToolUse') return {}
              if (!(await asks.refusedBefore(toolUseID))) return {}
              return {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'deny',
                  permissionDecisionReason: REPLY_NOT_SENT,
                },
              }
            },
          ],
        },
      ],
      PostToolUseFailure: [
        ...(options.hooks?.PostToolUseFailure ?? []),
        {
          hooks: [
            async (input) => {
              if (live() && input.hook_event_name === 'PostToolUseFailure' && !input.is_interrupt)
                asks.noteFailed(input.tool_use_id)
              return {}
            },
          ],
        },
      ],
    },
  }
}
