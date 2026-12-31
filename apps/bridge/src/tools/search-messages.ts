// `search_messages`: the app's chat search (src/search) for the agent. A thread's own session finds only its own messages.
import { type FrameOf, IsoTs, neutralizeControlTags } from '@talos-app/protocol'
import { laneSearch } from '../search/lane.ts'
import { instantsOf } from '../wake-me/time.ts'
import { localDayBounds } from '../worker/handoff.ts'
import { fail, needStr, ok, ToolError } from './common.ts'
import { type ToolRecord, WORKER_READS_OWN_THREAD } from './define.ts'
import { historyLine } from './threads.ts'

/** Both bounds are inclusive. A calendar date covers the owner's whole local day. */
function bound(value: unknown, end: boolean, zone: string): string | null {
  if (value === undefined) return null
  if (typeof value === 'string') {
    if (IsoTs.safeParse(value).success && Number.isFinite(Date.parse(value))) return new Date(value).toISOString()
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      const noon = instantsOf(`${value}T12:00`, zone)[0]
      if (noon !== undefined) {
        const day = localDayBounds(noon, zone)
        return new Date(end ? day.next - 1 : day.start).toISOString()
      }
    }
  }
  throw new ToolError('Use a calendar date or a timestamp with a time zone.')
}

export const searchMessages: ToolRecord = {
  name: 'search_messages',
  group: 'search',
  headless: true,
  ...WORKER_READS_OWN_THREAD,
  description:
    'Search chats with distinctive words. Put dates in after/before. Use from=owner for what the owner said. Around a hit use read_thread.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      thread_id: { type: 'string', description: 'Only this thread. In a thread session: your own id (required).' },
      from: { type: 'string', enum: ['owner', 'agent'] },
      after: { type: 'string', description: 'On or after this local date (YYYY-MM-DD) or ISO timestamp with zone.' },
      before: { type: 'string', description: 'On or before this local date (YYYY-MM-DD) or ISO timestamp with zone.' },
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
      const zone = ctx.config.config.timezone || 'UTC'
      const after = bound(args.after, false, zone)
      const before = bound(args.before, true, zone)
      if (after && before && after > before) throw new ToolError('The start date must come before the end date.')
      const filters = {
        thread_ids: asked === undefined ? [] : [asked],
        from,
        has_file: null,
        after,
        before,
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
