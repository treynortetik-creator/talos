// share_page: the agent's side of a link for people without Talos. The card, the tap and the link are in ../page-share.ts; a thread's own
// session reaches them over the hub, as the thread the hub proved.
import { fail, ok, postThreadArg, threadProps } from './common.ts'
import { OWN_THREAD, type ToolRecord } from './define.ts'
import { viaMain } from './schedules.ts'

export const sharePage: ToolRecord = {
  name: 'share_page',
  group: 'pages',
  headless: false,
  ...OWN_THREAD,
  liveOnly: true,
  description:
    "Share a page or a file by link with people who have no Talos. make: Talos asks the owner itself (no card of yours); link, password and end come at once if they always allow it, else after the tap. Only that version. A page's new link replaces the old; a file's does not: stop the old one. stop: link off. list: this thread's links.",
  inputSchema: {
    type: 'object',
    properties: {
      ...threadProps,
      action: { type: 'string', enum: ['make', 'stop', 'list'] },
      page_id: { type: 'string', description: 'make, stop: a page of this thread; for a file see list.' },
      file_path: {
        type: 'string',
        description: "make, instead of page_id: a file, under the rules of reply's files. 10 MB at most.",
      },
      password: {
        type: ['boolean', 'string'],
        description: 'make: true makes one (default), a text is used as it is, false is none.',
      },
      ends_days: { type: 'number', enum: [1, 7, 30, 0], description: 'make: 30 is the default, 0 is never.' },
    },
    required: ['thread_id', 'action'],
    additionalProperties: false,
  },
  async handler(ctx, args) {
    const thread = postThreadArg(ctx, args)
    if (ctx.worker) return viaMain(ctx, 'share_page', { ...args, thread_id: thread })
    const r = (await ctx.pageShare?.run(thread, args)) ?? {
      ok: false,
      text: 'share_page needs the live main bridge.',
    }
    return r.ok ? ok(r.text) : fail(r.text)
  },
}
