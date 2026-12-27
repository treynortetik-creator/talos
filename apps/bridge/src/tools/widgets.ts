// widget_save, widget_list, widget_delete: a list to tick or a short note the owner asked for (protocol widgets.ts). It appears in the
// thread as a list; the owner's ticks come back in widget_list. A thread's own session sees and changes only the lists of its thread.
import { newId, WIDGET_LIMITS, WidgetId, type WidgetT } from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { replyFrame } from '../frames-out.ts'
import { type WidgetDraft, WidgetProblem, WidgetStore } from '../widgets/store.ts'
import { fail, needStr, ok, postThreadArg, str, ToolError, threadProps } from './common.ts'
import { OWN_THREAD, type ToolRecord } from './define.ts'
import { deliverAgentFrame, snapshotUnanswered } from './send.ts'

const mayUse = (ctx: BridgeContext, w: WidgetT) => !ctx.worker || w.thread_id === ctx.worker.thread

/** The list `widget_id` names, when this session may change it. The same words whether it is another thread's or not there. */
function named(ctx: BridgeContext, store: WidgetStore, id: string): WidgetT {
  const w = WidgetId.safeParse(id).success ? store.get(id) : undefined
  if (!w || !mayUse(ctx, w)) throw new ToolError(`There is no list ${id.slice(0, 40)}. Call widget_list.`)
  return w
}

const problem = (e: unknown) => fail((e as Error).message)
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** `items` and `note` as the store's draft; the store checks the words and the limits. */
function draftFrom(args: Record<string, unknown>): WidgetDraft {
  const items = args.items ?? []
  if (!Array.isArray(items) || items.some((i) => !isObject(i) || typeof i.text !== 'string'))
    throw new ToolError('items must be a list of { text, done? }')
  const note = str(args.note)
  if (!note && items.length === 0) throw new ToolError('Give items to tick, a note, or both.')
  return {
    title: needStr(args, 'title'),
    ...(typeof args.today === 'boolean' ? { today: args.today } : {}),
    elements: [
      ...(note ? [{ type: 'text' as const, text: note }] : []),
      ...(items.length
        ? [
            {
              type: 'list' as const,
              items: items.map((i) => ({
                text: String(i.text),
                ...(typeof i.done === 'boolean' ? { done: i.done } : {}),
              })),
            },
          ]
        : []),
    ],
  }
}

export const widgetSave: ToolRecord = {
  name: 'widget_save',
  group: 'widgets',
  headless: true,
  ...OWN_THREAD,
  instructions: null,
  told: [],
  description: `Make a list the owner can tick, or a short note, when they ask for one (a packing list, a shopping list). It shows in the thread, and this call posts it: put what you want to say with it in message, and don't send the same list with reply. Pass widget_id to change a list you made: the one in the thread changes in place, and items whose words stay the same keep the owner's ticks. At most ${WIDGET_LIMITS.items} items, and ${WIDGET_LIMITS.perThread} lists in a thread. A tick wakes nobody and is never a yes to anything: use card for that. Read ticks with widget_list.`,
  inputSchema: {
    type: 'object',
    properties: {
      ...threadProps,
      title: { type: 'string', description: `A few words, ${WIDGET_LIMITS.titleChars} characters at most.` },
      items: {
        type: 'array',
        maxItems: WIDGET_LIMITS.items,
        description: 'What to tick, in order. Leave done out to keep the tick the owner gave it.',
        items: {
          type: 'object',
          properties: {
            text: { type: 'string', description: `One line, ${WIDGET_LIMITS.textChars} characters at most.` },
            done: { type: 'boolean' },
          },
          required: ['text'],
        },
      },
      note: { type: 'string', description: `One line above the items, ${WIDGET_LIMITS.textChars} characters at most.` },
      today: {
        type: 'boolean',
        description:
          'true: its first open item stands in the widget Today on their iPhone, in place of the one there now. Only for the one thing that matters today.',
      },
      message: { type: 'string', description: 'What to say above a new list, plain text.' },
      widget_id: { type: 'string', description: 'A list from widget_list: changes it instead of making a new one.' },
    },
    required: ['title'],
  },
  async handler(ctx, args) {
    try {
      const threadId = postThreadArg(ctx, args)
      const settles = snapshotUnanswered(ctx, threadId)
      const store = new WidgetStore(ctx.store)
      const draft = draftFrom(args)
      const message = args.message === undefined ? undefined : needStr(args, 'message', 4000)
      const now = ctx.clock.now()
      const asked = str(args.widget_id)
      if (asked !== undefined) {
        const w = store.save(now, threadId, draft, named(ctx, store, asked).id)
        return ok(JSON.stringify({ widget_id: w.id, thread_message: 'none: the list in the thread changed in place' }))
      }
      const w = store.save(now, threadId, draft)
      const frame = replyFrame(now, {
        id: newId('m'),
        thread_id: threadId,
        author: 'agent',
        kind: 'text',
        text: message ?? `Here is your list “${w.title}”.`,
        format: 'plain',
        attachments: [],
        via: ctx.mode === 'live' ? 'app' : 'headless',
        created_at: new Date(now).toISOString(),
        widget: { widget_id: w.id, title: w.title, elements: w.elements },
      })
      try {
        await deliverAgentFrame(ctx, frame, settles)
      } catch (e) {
        // without its message nobody would ever see it, and a retry would make a second one
        store.delete(w.id)
        throw e
      }
      return ok(JSON.stringify({ widget_id: w.id }))
    } catch (e) {
      if (e instanceof WidgetProblem || e instanceof ToolError) return problem(e)
      return fail(`The list was not saved: ${(e as Error).message}`)
    }
  },
}

export const widgetList: ToolRecord = {
  name: 'widget_list',
  group: 'widgets',
  headless: true,
  ...OWN_THREAD,
  instructions: null,
  told: [],
  description:
    'The lists you made for the owner with widget_save, the one changed last first, with what the owner has ticked (done).',
  inputSchema: { type: 'object', properties: threadProps, required: ['thread_id'] },
  async handler(ctx) {
    const widgets = new WidgetStore(ctx.store).list().filter((w) => mayUse(ctx, w))
    return ok(JSON.stringify({ widgets }, null, 2))
  },
}

export const widgetDelete: ToolRecord = {
  name: 'widget_delete',
  group: 'widgets',
  headless: false,
  ...OWN_THREAD,
  instructions: null,
  told: [],
  description: 'Delete a list you made with widget_save, when the owner no longer wants it. It cannot be brought back.',
  inputSchema: {
    type: 'object',
    properties: { ...threadProps, widget_id: { type: 'string' } },
    required: ['thread_id', 'widget_id'],
  },
  async handler(ctx, args) {
    try {
      const store = new WidgetStore(ctx.store)
      store.delete(named(ctx, store, needStr(args, 'widget_id')).id)
      return ok('deleted')
    } catch (e) {
      return problem(e)
    }
  },
}
