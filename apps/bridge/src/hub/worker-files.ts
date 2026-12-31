// What a thread session asks the main bridge to send for it (R0754 step 1b), so the session holds no key: a file (`media_put`), the
// audio of a spoken reply (`voice_put`) and an HTML page (`page_begin`, `page_chunk`, `page_end`). They run over the session's own hub
// connection, as the thread that connection proved: nothing in a request can name another thread. Each op that makes a signed call
// proves the session again first (hub/server.ts `proveAsker`, the same nonce and pane-group rule as a hook, no settings recheck): a
// pane that was restarted, or a pid that left it, loses these ops at once. A file is never sent over the hub: the bridge reads it
// itself, by the same worker rules the session's own tool applies (media.ts `checkUploadable`). A page is sent in pieces, each under
// the hub's line size, so an older main bridge (which drops a longer line) simply answers "unknown tool".
import { createHash, randomBytes } from 'node:crypto'
import { PageId, PageTitle, threadSessionMode } from '@talos-app/protocol'
import { z } from 'zod'
import type { BridgeContext } from '../context.ts'
import { MAX_PAGE_BYTES, notWhole, postPage } from '../pages-relay.ts'
import { senderFor, voiceAttachment } from '../tools/send.ts'

export const FILE_TOOLS = new Set(['media_put', 'voice_put', 'page_begin', 'page_chunk', 'page_end'])
export const PROOF_REFUSED = "Talos couldn't confirm which thread this came from, so nothing was sent."
/** A page the session is sending: freed when it ends, when a new one begins, when the line goes quiet, or when the connection closes. */
export type PageUp = {
  /** What `page_begin` answered: every piece and the end must carry it, so a piece of another page is never taken for this one. */
  token: string
  title: string
  pageId?: string
  size: number
  sha256: string
  chunks: Buffer[]
  bytes: number
  next: number
  idle: unknown
}
export type FileConn = { page?: PageUp }
export type FileDeps = {
  ctx: BridgeContext
  hasKey(): boolean
  /** A refusal code, or null when this connection's session is who it said it is (and its pane is still its own). */
  prove(c: FileConn, what: string): string | null
}
type Out = { ok: boolean; text: string }

const PAGE_IDLE_MS = 30_000
export const PAGE_BUSY =
  'Another page from this thread is still being sent, so this one was not started. Nothing was published. Try again in a moment.'
const NO_KEY = 'The bridge has no key. Run: talos-app init --relay-url <url>.'
const refuse = (text: string): Out => ({ ok: false, text })
const done = (v: unknown): Out => ({ ok: true, text: JSON.stringify(v) })
const Str = (max: number) => z.string().min(1).max(max)
const MediaArgs = z.strictObject({
  path: Str(4096),
  role: z.enum(['attachment', 'voice_reply']).optional(),
  // a display title of any sane length: media.upload cleans and clips it to a 200-unit file name, as Main does
  name: Str(4096).optional(),
  mime: Str(100).optional(),
  kind: z.enum(['image', 'audio', 'voice_note', 'video', 'file', 'html']).optional(),
  thumbnail: z.boolean().optional(),
})
const VoiceArgs = z.strictObject({ text: Str(1500) })
const BeginArgs = z.strictObject({
  title: z.string(),
  page_id: z.string().optional(),
  thread_id: z.string().optional(),
  size: z.number().int().min(1).max(MAX_PAGE_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
})
const ChunkArgs = z.strictObject({
  token: z.string().max(80),
  n: z.number().int().min(0),
  b64: z.string().max(300_000),
})
const EndArgs = z.strictObject({ token: z.string().max(80) })

/** Frees the page this connection was sending, if any (the connection closed, or the page ended or was dropped). */
export function dropPage(d: { ctx: BridgeContext }, c: FileConn): void {
  if (c.page) d.ctx.clock.clearTimeout(c.page.idle)
  delete c.page
}

const argProblem = (tool: string, e: z.ZodError) =>
  refuse(`${tool}: ${e.issues[0]?.message ?? 'the arguments are not right'}`)

export async function runFileTool(
  d: FileDeps,
  c: FileConn,
  thread: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<Out> {
  const { ctx } = d
  if (tool !== 'page_chunk') {
    if (threadSessionMode(ctx.config.config, thread) !== 'dedicated') {
      dropPage(d, c)
      return refuse(`Thread "${thread}" no longer has its own session; the main session handles it now. Stop here.`)
    }
    if (d.prove(c, `${tool} request`)) {
      dropPage(d, c)
      return refuse(PROOF_REFUSED)
    }
    if (!d.hasKey()) return refuse(NO_KEY)
  }
  try {
    switch (tool) {
      case 'media_put': {
        const a = MediaArgs.safeParse(args)
        if (!a.success) return argProblem(tool, a.error)
        const { path, ...o } = a.data
        // the thread, and the folders its lead's markers protect, come from the bridge's own config, never from the line
        return done(await ctx.media.upload(path, { ...o, sender: senderFor(ctx, thread) }))
      }
      case 'voice_put': {
        const a = VoiceArgs.safeParse(args)
        if (!a.success) return argProblem(tool, a.error)
        return done(await voiceAttachment(ctx, a.data.text))
      }
      case 'page_begin':
        return pageBegin(d, c, thread, args)
      case 'page_chunk':
        return pageChunk(d, c, args)
      default:
        return await pageEnd(d, c, thread, args)
    }
  } catch (e) {
    ctx.log.warn('hub: a thread session op failed', { tool, thread, error: (e as Error).message })
    return refuse((e as Error).message.slice(0, 300))
  }
}

function pageBegin(d: FileDeps, c: FileConn, thread: string, args: Record<string, unknown>): Out {
  // one page at a time on a connection: a second is refused, never allowed to drop the first one
  if (c.page) return refuse(PAGE_BUSY)
  const a = BeginArgs.safeParse(args)
  if (!a.success) return argProblem('page_begin', a.error)
  if (a.data.thread_id !== undefined && a.data.thread_id !== thread)
    return refuse(`This session belongs to thread "${thread}" and can only send into it. Nothing was sent.`)
  if (!PageTitle.safeParse(a.data.title).success) return refuse('page_begin: the title is not one line of text')
  if (a.data.page_id !== undefined && !PageId.safeParse(a.data.page_id).success)
    return refuse('page_begin: page_id is not a page id')
  const page: PageUp = {
    token: `pt_${randomBytes(12).toString('hex')}`,
    title: a.data.title,
    ...(a.data.page_id ? { pageId: a.data.page_id } : {}),
    size: a.data.size,
    sha256: a.data.sha256,
    chunks: [],
    bytes: 0,
    next: 0,
    idle: undefined,
  }
  armIdle(d, c, page)
  c.page = page
  return { ok: true, text: page.token }
}

function armIdle(d: FileDeps, c: FileConn, page: PageUp) {
  d.ctx.clock.clearTimeout(page.idle)
  page.idle = d.ctx.clock.setTimeout(() => {
    if (c.page === page) delete c.page
  }, PAGE_IDLE_MS)
}

function pageChunk(d: FileDeps, c: FileConn, args: Record<string, unknown>): Out {
  const page = c.page
  if (!page) return refuse(notWhole('no page was started'))
  const a = ChunkArgs.safeParse(args)
  if (!a.success) {
    dropPage(d, c)
    return refuse(notWhole('a piece was not readable'))
  }
  // a piece of some other page is refused and the page in flight is left alone
  if (a.data.token !== page.token) return refuse(notWhole('that piece belongs to another page'))
  if (a.data.n !== page.next) {
    dropPage(d, c)
    return refuse(notWhole('a piece is missing or out of order'))
  }
  const piece = Buffer.from(a.data.b64, 'base64')
  if (page.bytes + piece.length > page.size) {
    dropPage(d, c)
    return refuse(notWhole('it is longer than it said'))
  }
  page.chunks.push(piece)
  page.bytes += piece.length
  page.next++
  armIdle(d, c, page)
  return { ok: true, text: 'ok' }
}

async function pageEnd(d: FileDeps, c: FileConn, thread: string, args: Record<string, unknown>): Promise<Out> {
  const page = c.page
  if (!page) return refuse(notWhole('no page was started'))
  const a = EndArgs.safeParse(args)
  if (!a.success || a.data.token !== page.token) return refuse(notWhole('that is not the page that was started'))
  dropPage(d, c)
  if (page.bytes !== page.size) return refuse(notWhole(`${page.bytes} of ${page.size} bytes came`))
  const html = Buffer.concat(page.chunks)
  if (createHash('sha256').update(html).digest('hex') !== page.sha256)
    return refuse(notWhole('it was changed on the way'))
  return done(
    await postPage(d.ctx.http, {
      threadId: thread,
      title: page.title,
      ...(page.pageId ? { pageId: page.pageId } : {}),
      html,
    }),
  )
}
