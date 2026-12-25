// `app_show`, `app_result`, `list_apps` (MCP-APPS-SPEC M5.3). Registered only when the owner turned apps on.
import { AppToolError } from '../apps/service.ts'
import { fail, needStr, ok, postThreadArg, str, type Tool, threadProps } from './common.ts'
import { NOT_FOR_WORKERS, type ToolRecord } from './define.ts'

function service(ctx: Parameters<Tool['handler']>[0]) {
  if (!ctx.apps) throw new AppToolError('Apps are not available in this session.')
  return ctx.apps
}

/** What the agent is told about apps, in the description of `app_show`. */
export const APP_INSTRUCTIONS = `The note comes after a connector tool with a view ran for the owner (\`list_apps\` shows which have one). Show each result once.
\`kind=app_tool_call\`: call the named tool on the named server once, with exactly the arguments shown; Talos gives the result to the app. If you can't, call \`app_result\` with \`ok:false\`. If Talos blocks it, tell the owner.
A \`card_action\` for an \`app_action\` card: call that tool once, then \`card_result\`.
\`kind=app_message\`: text an app sent after the owner tapped something. Answer in that thread.`

export const appShow: ToolRecord = {
  name: 'app_show',
  group: 'apps',
  headless: false,
  ...NOT_FOR_WORKERS,
  instructions: APP_INSTRUCTIONS,
  told: [],
  liveOnly: true,
  description:
    'Show the app view of a connector result in a thread. Call it after a Talos note gives a capture id, when the result is worth seeing.',
  inputSchema: {
    type: 'object',
    properties: {
      ...threadProps,
      capture_id: { type: 'string', description: 'The capture id from the Talos note.' },
      caption: { type: 'string', description: 'Up to 280 characters, markdown.' },
    },
    required: ['thread_id', 'capture_id'],
  },
  async handler(ctx, args) {
    try {
      const svc = service(ctx)
      const thread = postThreadArg(ctx, args)
      const capture = needStr(args, 'capture_id', 100)
      const caption = str(args.caption)
      if (caption !== undefined && caption.length > 280) throw new AppToolError('caption is over 280 characters')
      return ok(await svc.show({ threadId: thread, captureId: capture, caption }))
    } catch (e) {
      return fail((e as Error).message)
    }
  },
}

export const appResult: ToolRecord = {
  name: 'app_result',
  group: 'apps',
  headless: false,
  ...NOT_FOR_WORKERS,
  instructions: null,
  told: [],
  liveOnly: true,
  description: 'Refuse an app request you were told about and cannot run: ok must be false.',
  inputSchema: {
    type: 'object',
    properties: {
      request_id: { type: 'string' },
      ok: { type: 'boolean', description: 'Always false: results of app calls go to the app by themselves.' },
      text: { type: 'string', description: 'Up to 2000 characters.' },
    },
    required: ['request_id', 'ok'],
  },
  async handler(ctx, args) {
    try {
      const svc = service(ctx)
      const id = needStr(args, 'request_id', 100)
      if (args.ok !== false)
        throw new AppToolError('app_result is for refusals only: pass ok:false. Results reach the app on their own.')
      const text = str(args.text)
      if (text !== undefined && text.length > 2000) throw new AppToolError('text is over 2000 characters')
      return ok(await svc.decline(id, text))
    } catch (e) {
      return fail((e as Error).message)
    }
  },
}

export const listApps: ToolRecord = {
  name: 'list_apps',
  group: 'apps',
  headless: false,
  ...NOT_FOR_WORKERS,
  instructions: null,
  told: [],
  liveOnly: true,
  description: 'The apps the owner approved: label, server, which tools show a view, and which tools an app may call.',
  inputSchema: { type: 'object', properties: {} },
  async handler(ctx) {
    try {
      return ok(service(ctx).listApps())
    } catch (e) {
      return fail((e as Error).message)
    }
  },
}

/** The three app tools, for table.ts. */
export const APP_TOOL_RECORDS: ToolRecord[] = [appShow, appResult, listApps]
