// `search_messages`: the app's chat search (src/search) for the agent. A thread's own session finds only its own messages.
import { type FrameOf, neutralizeControlTags } from '@talos-app/protocol'
import { laneSearch } from '../search/lane.ts'
import { fail, needStr, ok, ToolError } from './common.ts'
import { type ToolRecord, WORKER_READS_OWN_THREAD } from './define.ts'
import { historyLine } from './threads.ts'

export const searchMessages: ToolRecord = {
  name: 'search_messages',
  group: 'search',
  headless: true,
  ...WORKER_READS_OWN_THREAD,
  instructions: null,
  told: [],
  description: 'Search past chat messages. Around a hit: `read_thread`.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      thread_id: { type: 'string', description: 'Only this thread. In a thread session: your own id (required).' },
      from: { type: 'string', enum: ['owner', 'agent'] },
      limit: { type: 'number', description: 'Up to 50, default 10.' },
    },
    required: ['query'],
  },
  async handler(ctx, args) {
    try {
      const own = ctx.worker?.thread
      if (!ctx.search) throw new ToolError('Search is not available.')
      const q = needStr(args, 'query')
      // `chat_id` is the alias the other tools take. Not threadArg: it marks the thread's waiting messages Seen, and a search is not reading.
      const asked = args.thread_id === undefined ? args.chat_id : args.thread_id
      if (asked !== undefined && typeof asked !== 'string') throw new ToolError('thread_id must be text')
      if (own && asked !== own) throw new ToolError('Search covers only your own thread. Use read_thread.')
      if (!own && asked !== undefined && !ctx.config.thread(asked))
        throw new ToolError(`Unknown thread "${asked}". Valid thread ids: ${ctx.config.threadIds().join(', ')}`)
      const limit = Math.min(50, Math.max(1, Math.floor(typeof args.limit === 'number' ? args.limit : 10)))
      const from = args.from === 'owner' || args.from === 'agent' ? args.from : 'any'
      const filters = {
        thread_ids: asked === undefined ? [] : [asked],
        from,
        has_file: null,
        after: null,
        before: null,
      }
      const svc = own ? laneSearch(ctx.search, own) : ctx.search
      const res = await svc.query({ q, filters, sort: 'relevance', cursor: null, limit } as FrameOf<'search.query'>)
      const lines = res.hits.flatMap((h) => {
        const m = ctx.store.getMessage(h.message_id)
        return m ? [`[${h.thread_id}] ${historyLine(ctx, m, h)}`] : []
      })
      const out = [neutralizeControlTags(lines.join('\n')) || '(no messages found)']
      // so that neither a short list nor an empty one reads as all there is
      if (res.next_cursor !== null || res.total_estimate > res.hits.length) out.push('(more matches: narrow the query)')
      if (res.index !== 'ready') out.push('(search index not complete: some messages may be missing)')
      return ok(out.join('\n'))
    } catch (e) {
      return fail((e as Error).message)
    }
  },
}
