// The thread session's side of its files and pages (R0754 step 1b): it holds no key, so it asks the main bridge over its own hub
// connection (hub/worker-files.ts has the other end). Hub down reads as "the main session isn't answering" (after waiting out a restart of Main); an answer that never came reads as
// the existing "may or may not have gone" line; a main bridge too old to know the ops says so and asks for a restart.
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import type { AttachmentRefT } from '@talos-app/protocol'
import type { HubClient } from '../hub/client.ts'
import { say } from '../owner-words.ts'
import { notWhole, type PagePost } from '../pages-relay.ts'
import { AnswerLostError } from '../transport.ts'

/** Raw bytes per page piece: 160 KiB is about 214 KB as base64, under the hub's 300 KiB line. */
export const PAGE_PIECE_BYTES = 160 * 1024

export const oldHubText = () =>
  say({
    mac: "Talos on this Mac is older than this thread session, so it can't send files or pages for it yet. Restart Talos, then try again. Nothing was sent.",
    linux:
      "Talos on this computer is older than this thread session, so it can't send files or pages for it yet. Restart Talos, then try again. Nothing was sent.",
  })

/** The answer's text. Throws the owner's words for hub down, an answer lost, an old hub, or the bridge's own refusal. */
async function ask(hub: HubClient, tool: string, args: Record<string, unknown>, timeoutMs: number): Promise<string> {
  // a restart of Main is waited out (hub-hold.ts); nothing has been asked yet, so a hub that is not back means nothing was done
  const r = await hub.turn(() => hub.rpc(tool, args, timeoutMs), timeoutMs)
  if (r.lost) throw new AnswerLostError()
  if (r.ok) return r.text
  if (/^unknown tool /.test(r.text)) throw new Error(oldHubText())
  throw new Error(r.text)
}

/** `MediaStore.remote` for a thread session: the bridge reads the path (no bytes cross the hub) and uploads it. */
export function hubMediaRemote(hub: HubClient) {
  return async (path: string, o: Record<string, unknown>): Promise<AttachmentRefT> => {
    let mb = 0
    try {
      mb = Math.ceil(statSync(path).size / 1_000_000)
    } catch {
      // the bridge will say what is wrong with the path
    }
    return JSON.parse(await ask(hub, 'media_put', { path, ...o }, 30_000 + 3_000 * mb)) as AttachmentRefT
  }
}

/** The audio of a spoken reply, made by the bridge: a ref or the reason there is none. Never rejects. */
export async function hubVoice(
  hub: HubClient,
  text: string,
): Promise<{ ok: true; ref: AttachmentRefT } | { ok: false; reason: string }> {
  try {
    return JSON.parse(await ask(hub, 'voice_put', { text }, 180_000))
  } catch (e) {
    return { ok: false, reason: (e as Error).message.slice(0, 200) }
  }
}

/** Pages in flight per hub link: one at a time (the bridge holds one open page per connection), the next waits its turn. */
const pageTurns = new WeakMap<HubClient, Promise<unknown>>()

/** Sends a page in pieces and returns the relay's answer as the bridge got it. A lost answer to the last step throws AnswerLostError. */
export function hubPage(
  hub: HubClient,
  a: { threadId: string; title: string; pageId?: string; html: Uint8Array },
): Promise<PagePost> {
  const run = () => sendPage(hub, a)
  const turn = (pageTurns.get(hub) ?? Promise.resolve()).then(run, run)
  pageTurns.set(
    hub,
    turn.catch(() => undefined),
  )
  return turn
}

async function sendPage(
  hub: HubClient,
  a: { threadId: string; title: string; pageId?: string; html: Uint8Array },
): Promise<PagePost> {
  // before the last step nothing is published, so a lost answer there is "not received whole"
  const step = async (tool: string, args: Record<string, unknown>, ms: number) => {
    try {
      return await ask(hub, tool, args, ms)
    } catch (e) {
      if (e instanceof AnswerLostError && tool !== 'page_end') throw new Error(notWhole('Talos stopped answering'))
      throw e
    }
  }
  const token = await step(
    'page_begin',
    {
      title: a.title,
      ...(a.pageId ? { page_id: a.pageId } : {}),
      thread_id: a.threadId,
      size: a.html.length,
      sha256: createHash('sha256').update(a.html).digest('hex'),
    },
    15_000,
  )
  for (let at = 0, n = 0; at < a.html.length; at += PAGE_PIECE_BYTES, n++)
    await step(
      'page_chunk',
      { token, n, b64: Buffer.from(a.html.subarray(at, at + PAGE_PIECE_BYTES)).toString('base64') },
      15_000,
    )
  return JSON.parse(await step('page_end', { token }, 90_000)) as PagePost
}
