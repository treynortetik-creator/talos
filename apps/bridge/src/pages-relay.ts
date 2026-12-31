// The one signed call that publishes a page: POST /bridge/pages with the raw HTML. The live bridge makes it for itself (publish_page,
// tools/pages.ts) and for a thread session that sends the page over the hub (hub/worker-files.ts); both read the answer the same way.
import { createHash } from 'node:crypto'
import { type BridgePageLinksT, PAGE_LIMITS } from '@talos-app/protocol'
import type { RelayHttp } from './relay-http.ts'

export type PagePost = { status: number; body: unknown }

/** The relay's answer to a page: its status, and its JSON body when it took the page (200 or 201) or had no room for it (507: the body says which). Network failures throw. */
export async function postPage(
  http: Pick<RelayHttp, 'request'>,
  a: { threadId: string; title: string; pageId?: string; html: Uint8Array },
): Promise<PagePost> {
  const q = new URLSearchParams({ thread_id: a.threadId, title: a.title, ...(a.pageId ? { page_id: a.pageId } : {}) })
  const res = await http.request(
    'POST',
    `/bridge/pages?${q}`,
    a.html,
    {
      'content-type': 'text/html; charset=utf-8',
      'x-talos-sha256': createHash('sha256').update(a.html).digest('hex'),
    },
    { timeoutMs: 15_000 + 2_000 * Math.ceil(a.html.length / (1024 * 1024)) },
  )
  const body =
    res.status === 200 || res.status === 201 || res.status === 507 ? await res.json().catch(() => null) : null
  return { status: res.status, body }
}

/** One call about a thread's share links: `POST /bridge/page-links`. Network failures throw. */
export async function askPageLinks(http: Pick<RelayHttp, 'request'>, a: BridgePageLinksT): Promise<PagePost> {
  const type = { 'content-type': 'application/json' }
  const res = await http.request('POST', '/bridge/page-links', JSON.stringify(a), type, { timeoutMs: 15_000 })
  return { status: res.status, body: await res.json().catch(() => null) }
}

/** The largest page, in bytes (the relay's own limit). */
export const MAX_PAGE_BYTES = PAGE_LIMITS.versionBytes

/** What a thread session reads when the page it sent did not arrive complete: nothing was published. */
export const notWhole = (what: string) => `The page was not received whole (${what}). Nothing was published. Try again.`
