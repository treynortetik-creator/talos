// publish_page: an org page (docs/ORG-PAGES-SPEC.md, phase 1). The agent publishes a thread's HTML page to the relay, or a
// new version of a page it published from the same thread; the relay keeps it past the 7-day media buffer and serves it to the
// owner's own signed-in devices, sandboxed. The agent can never share a page: share, unshare, restore and delete are the
// owner's, signed by a device key. The page runs in an opaque origin with no network, so everything must be inline.
import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import {
  newId,
  PAGE_LIMITS,
  PAGES_FULL,
  PageId,
  PagePublished,
  type PagePublishedT,
  PageTitle,
  RELAY_STORAGE_LOW,
} from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { replyFrame } from '../frames-out.ts'
import { type PagePost, postPage } from '../pages-relay.ts'
import { AnswerLostError } from '../transport.ts'
import { hubPage } from '../worker/hub-files.ts'
import { fail, needStr, ok, postThreadArg, str, ToolError, threadProps } from './common.ts'
import { OWN_THREAD, type ToolRecord } from './define.ts'
import { confirmAnswered, deliverAgentFrame, snapshotUnanswered, type UnansweredSnapshot, workerOpts } from './send.ts'

// Per session. A lost publish answer leaves a row to build. Once built, keep the original reply and the
// owner messages it answers until the hub or relay takes it, even if the worker misses the acknowledgement.
type PendingRow = {
  settles: UnansweredSnapshot
  frame?: ReturnType<typeof replyFrame>
  sending?: Promise<void>
}
const pendingRows = new Map<string, PendingRow>()

// Survives a restart: a page version whose thread row is not yet durably queued, by thread, page and version, with the
// message id to reuse so a retry never posts a second row.
const PENDING_KV = 'page_pending:'
const pendingKey = (threadId: string, pageId: string, version: unknown) =>
  `${PENDING_KV}${threadId}:${pageId}:${version}`
function storedMessageId(ctx: BridgeContext, kvKey: string): string | undefined {
  const raw = ctx.store.kvGet(kvKey)
  if (raw === undefined) return undefined
  try {
    const id = (JSON.parse(raw) as { id?: unknown }).id
    return typeof id === 'string' ? id : undefined
  } catch {
    return undefined
  }
}

/** The row is with the hub or relay: forget its stored id, unless a newer row for the same version has taken its place. */
function forgetStored(ctx: BridgeContext, kvKey: string, messageId: string) {
  if (storedMessageId(ctx, kvKey) === messageId) ctx.store.kvDelete(kvKey)
}

async function announcePage(
  ctx: BridgeContext,
  row: PendingRow,
  page: PagePublishedT,
  { threadId, title, pageId }: { threadId: string; title: string; pageId: string | undefined },
) {
  if (row.frame) {
    // The hub shares history and the outbox with the worker. A local message alone proves nothing:
    // we store it before sending. A relay sequence number or a queued frame means the hub took it.
    if (ctx.store.outboxGet(row.frame.id) || ctx.store.getMessage(row.frame.message.id)?.seq !== undefined) {
      ctx.seen.answered(threadId, row.settles)
      confirmAnswered(ctx, row.settles)
      forgetStored(ctx, pendingKey(threadId, page.page_id, page.version), row.frame.message.id)
      return
    }
  } else {
    const now = ctx.clock.now()
    const kvKey = pendingKey(threadId, page.page_id, page.version)
    const id = storedMessageId(ctx, kvKey) ?? newId('m')
    ctx.store.kvSet(kvKey, JSON.stringify({ id }))
    row.frame = replyFrame(now, {
      id,
      thread_id: threadId,
      author: 'agent',
      kind: 'text',
      text: pageId ? `Updated the page “${title}”.` : `Published a page: “${title}”.`,
      format: 'plain',
      attachments: [],
      via: ctx.mode === 'live' ? 'app' : 'headless',
      created_at: new Date(now).toISOString(),
      page: { page_id: page.page_id, title, version: page.version },
    })
  }
  await deliverAgentFrame(ctx, row.frame, row.settles)
  forgetStored(ctx, pendingKey(threadId, page.page_id, page.version), row.frame.message.id)
}

/** The page's bytes: the inline `html`, or the file at `file_path` under the path rules of `reply`'s `files`. */
function pageBytes(ctx: BridgeContext, args: Record<string, unknown>): Uint8Array {
  // an empty `html` beside a file_path is still two answers to one question
  if ((args.html === undefined) === (args.file_path === undefined))
    throw new ToolError('give exactly one of html or file_path')
  if (args.file_path === undefined) {
    const html = new TextEncoder().encode(needStr(args, 'html'))
    if (html.length === 0) throw new ToolError('html is empty')
    if (html.length > PAGE_LIMITS.versionBytes) throw new ToolError('html is over 10 MB')
    return html
  }
  const path = needStr(args, 'file_path')
  const sender = workerOpts(ctx)
  const name = basename(path)
  // the size first, so a file that is far too big is never read into memory
  if (ctx.media.checkUploadable(path, sender).size > PAGE_LIMITS.versionBytes)
    throw new ToolError(`${name} is over 10 MB`)
  const bytes = ctx.media.readUploadable(path, sender)
  if (bytes.length === 0) throw new ToolError(`${name} is empty`)
  if (bytes.length > PAGE_LIMITS.versionBytes) throw new ToolError(`${name} is over 10 MB`)
  return bytes
}

const WEB = String.raw`(?:https?:)?\/\/[^\s"'<>)\\?#]+`
const WEB_PARTS = [
  new RegExp(String.raw`<(?:script|img|iframe|video|audio|source|embed)\b[^>]{0,2000}?\bsrc\s*=\s*["']?(${WEB})`, 'gi'),
  new RegExp(String.raw`url\(\s*["']?(${WEB})`, 'gi'),
  new RegExp(String.raw`@import\s+["']?(${WEB})`, 'gi'),
  new RegExp(String.raw`\bfetch\(\s*["'\`](${WEB})`, 'gi'),
]

/** Web addresses the page asks for, which stay blank in its sandbox (no network): a chart library, a font, a picture. At most five. Plain links and `canonical` are fine. */
export function webAddressesIn(html: Uint8Array): string[] {
  const text = new TextDecoder().decode(html)
  const found = new Set<string>()
  for (const re of WEB_PARTS) for (const m of text.matchAll(re)) found.add((m[1] ?? '').slice(0, 80))
  for (const tag of text.matchAll(/<link\b[^>]{0,2000}>/gi)) {
    if (!/\brel\s*=\s*["']?stylesheet/i.test(tag[0])) continue
    const href = new RegExp(String.raw`\bhref\s*=\s*["']?(${WEB})`, 'i').exec(tag[0])?.[1]
    if (href) found.add(href.slice(0, 80))
  }
  return [...found].slice(0, 5)
}

export const publishPage: ToolRecord = {
  name: 'publish_page',
  group: 'pages',
  headless: true,
  ...OWN_THREAD,
  instructions: null,
  told: [],
  description:
    'Publish an HTML page the owner can open from their devices (a report, a dashboard, a one-pager), kept longer than a thread attachment and versioned. Give the page as html, or as file_path for one already written to a file (exactly one of the two). Pass page_id to publish a new version of a page you published from this thread. The page runs sandboxed with no network: put every script, style, image (data: URL) and font inline, and fetch nothing. You cannot share a page; the owner shares it. Returns page_id, version and owner_url.',
  inputSchema: {
    type: 'object',
    properties: {
      ...threadProps,
      title: { type: 'string', description: `One line, ${PAGE_LIMITS.titleChars} characters at most.` },
      html: { type: 'string', description: 'The whole page, self-contained, 10 MB at most.' },
      file_path: {
        type: 'string',
        description:
          "Instead of html: the page's file, an absolute path, under the rules of reply's files. 10 MB at most.",
      },
      page_id: { type: 'string', description: 'A page you published from this thread: adds a version to it.' },
    },
    required: ['title'],
  },
  async handler(ctx, args) {
    try {
      const threadId = postThreadArg(ctx, args)
      // before the first await: a message the owner sends while the page publishes is not answered by this post
      const settles = snapshotUnanswered(ctx, threadId)
      const title = needStr(args, 'title')
      if (!PageTitle.safeParse(title).success)
        throw new ToolError(`title must be one line of 1 to ${PAGE_LIMITS.titleChars} characters`)
      const pageId = str(args.page_id)
      if (pageId !== undefined && !PageId.safeParse(pageId).success)
        throw new ToolError('page_id is not a page id (it looks like pg_ followed by 26 letters and digits)')
      const html = pageBytes(ctx, args)
      const args2 = { threadId, title, ...(pageId ? { pageId } : {}), html }
      let res: PagePost
      try {
        res = ctx.worker?.hub ? await hubPage(ctx.worker.hub, args2) : await postPage(ctx.http, args2)
      } catch (e) {
        // the page may be at the relay with no row in the thread: the retry must still post it
        if (e instanceof AnswerLostError && pageId) {
          const key = `${threadId}:${pageId}:${createHash('sha256').update(html).digest('hex')}`
          if (!pendingRows.has(key)) pendingRows.set(key, { settles })
        }
        throw e
      }
      if (res.status === 404)
        throw new ToolError(
          `No page ${pageId} was published from this thread. Publish without page_id to make a new page.`,
        )
      if (res.status === 507) {
        const low = (res.body as { error?: unknown } | null)?.error === RELAY_STORAGE_LOW.error
        throw new ToolError(low ? RELAY_STORAGE_LOW.message : PAGES_FULL.message)
      }
      if (res.status === 413) throw new ToolError('html is over 10 MB')
      if (res.status === 400)
        throw new ToolError('The relay refused the page: the title or the HTML is not valid UTF-8 text.')
      if (res.status !== 200 && res.status !== 201)
        throw new ToolError(`The relay did not take the page (HTTP ${res.status}). Try again.`)
      const out = PagePublished.safeParse(res.body)
      if (!out.success) throw new ToolError('The relay answered with something that is not a published page.')
      const key = `${threadId}:${out.data.page_id}:${out.data.version}`
      const kvKey = pendingKey(threadId, out.data.page_id, out.data.version)
      // The page just changed to this version, so a row built when it was current before (it may have been posted already) is not
      // this change's row: a new one is built, with its own id (issue 2158).
      if (!out.data.unchanged) {
        if (pendingRows.get(key)?.frame) pendingRows.delete(key)
        ctx.store.kvDelete(kvKey)
      }
      const pending = pendingRows.get(key) ?? (storedMessageId(ctx, kvKey) ? { settles } : undefined)
      if (!out.data.unchanged || pending) {
        const row: PendingRow = pending ?? { settles }
        pendingRows.set(key, row)
        try {
          // the thread may have been archived while the page was sent (issue 1988): the page is published, the row is not posted
          postThreadArg(ctx, args)
          row.sending ??= announcePage(ctx, row, out.data, { threadId, title, pageId })
          await row.sending
          if (pendingRows.get(key) === row) pendingRows.delete(key)
        } catch (e) {
          delete row.sending
          // the page is published either way: say so, so the agent does not publish it again
          return ok(
            JSON.stringify({ ...out.data, thread_message: `not posted: ${(e as Error).message}`.slice(0, 300) }),
          )
        }
      }
      const blank = webAddressesIn(html)
      return ok(
        JSON.stringify({
          ...out.data,
          ...(blank.length
            ? {
                note: `Published, but these can't load: ${blank.join(', ')}. Put them in the page and publish again with page_id.`,
              }
            : {}),
        }),
      )
    } catch (e) {
      return fail((e as Error).message)
    }
  },
}
