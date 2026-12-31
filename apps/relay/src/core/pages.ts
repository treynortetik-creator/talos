// The bridge publishes, and shares by link after a yes on its own card. Restore, delete and company shares take a signed owner action.
import { createHash } from 'node:crypto'
import {
  appCsp,
  BridgePageLinks,
  injectFrameLinkScript,
  LOCKED_PAGE_CSP,
  MediaId,
  PAGE_CSP,
  PAGE_LIMITS,
  PAGE_SANDBOX_ATTR,
  PAGE_WRAPPER_SCRIPT,
  PAGES_FULL,
  PageHash,
  PageId,
  type PageInfoT,
  PageOwnerAction,
  type PageOwnerActionT,
  PagePublishQuery,
  RELAY_STORAGE_LOW,
  ThreadId,
  verifyOwnerFrame,
} from '@talos-app/protocol'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { getSession, requireCsrf, requireSession } from '../auth/contract.ts'
import type { AppEnv } from '../services.ts'
import {
  bodyTimeout,
  idleBodyTimeout,
  lateRequest,
  limitBody,
  readBodyWithDeadline,
  smallBodyGuard,
} from './body-guard.ts'
import { bridgeAuth } from './index.ts'
import { bridgeLinks, escapeHtml, listLinks, makeLink, pageCaps, sharedPage, stopLink } from './page-links.ts'
import {
  type Deps,
  deletePage,
  pageInfo,
  pageRow,
  pagesBytes,
  prunePageCopies,
  publishPage,
  readVersion,
} from './pages-store.ts'
import { burnNonce, signedTsFresh } from './signed-nonce.ts'

const DAY_MS = 86_400_000
/** An owner action is a small signed object; anything bigger is not one. */
const ACTION_MAX_BYTES = 64 * 1024
/** Every /p response that is not the page itself (401, 404) is never rendered as a page. */
const ERROR_CSP = "sandbox; default-src 'none'"

// ---- routes -----------------------------------------------------------------------------------------------------------

export const pageRoutes = new Hono<AppEnv>()

const deps = (c: Context<AppEnv>): Deps => {
  const s = c.get('services')
  return { db: s.db, crypto: s.crypto, clock: s.clock, dataDir: s.env.DATA_DIR }
}
/** Missing, malformed, another thread's or not kept: one answer, so none can be told from the others. */
const notFound = (c: Context<AppEnv>) => c.json({ error: 'not_found' }, 404, { 'Cache-Control': 'no-store' })

pageRoutes.use('/p/*', async (c, next) => {
  await next()
  if (!c.res.headers.has('Content-Security-Policy')) c.res.headers.set('Content-Security-Policy', ERROR_CSP)
})

// The bridge publishes (create, or a new version). The query is part of the signed path, so the thread and title are the Mac's.
// /bridge/* reads the whole body before it can verify the signature: a fixed deadline, never an idle one (the bridge's own
// upload deadline for 10 MiB is 15 s + 2 s per MB).
const publishBodyGuard = [limitBody(() => PAGE_LIMITS.versionBytes), bodyTimeout(40_000)] as const

pageRoutes.post('/bridge/pages', ...publishBodyGuard, async (c) => {
  const auth = await bridgeAuth(c, PAGE_LIMITS.versionBytes)
  if (auth instanceof Response) return auth
  // the deadline passed while the body was read or the signature checked: the bridge was told 408, so nothing is stored
  if (lateRequest(c)) return c.json({ error: 'request_timeout' }, 408)
  const url = new URL(c.req.url)
  const parsed = PagePublishQuery.safeParse(Object.fromEntries(url.searchParams))
  if (!parsed.success || url.searchParams.getAll('title').length !== 1) return c.json({ error: 'bad_request' }, 400)
  const html = auth.body
  if (html.length === 0) return c.json({ error: 'bad_html' }, 400)
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(html)
  } catch {
    return c.json({ error: 'bad_html' }, 400)
  }
  const env = c.get('services').env
  const out = publishPage(deps(c), parsed.data, html, pageCaps(c.get('services')))
  if (out.kind === 'not_found') return notFound(c)
  if (out.kind === 'full') return c.json(PAGES_FULL, 507)
  if (out.kind === 'no_room') return c.json(RELAY_STORAGE_LOW, 507)
  return c.json(
    {
      page_id: out.page_id,
      version: out.version,
      unchanged: out.unchanged,
      owner_url: `${env.PUBLIC_ORIGIN}/p/${out.page_id}`,
    },
    out.status,
  )
})

// The Mac makes, ends and lists links for one thread's pages, after the owner's yes on its card (bridge page-share.ts).
pageRoutes.post('/bridge/page-links', smallBodyGuard(4096), async (c) => {
  const auth = await bridgeAuth(c, 4096)
  if (auth instanceof Response) return auth
  if (lateRequest(c)) return c.json({ error: 'request_timeout' }, 408)
  let raw: unknown
  try {
    raw = JSON.parse(new TextDecoder().decode(auth.body))
  } catch {
    raw = null
  }
  const parsed = BridgePageLinks.safeParse(raw)
  return parsed.success ? bridgeLinks(c, deps(c), parsed.data) : c.json({ error: 'bad_request' }, 400)
})

pageRoutes.post('/s/:token', smallBodyGuard(4096), (c) => sharedPage(c, deps(c)))
pageRoutes.get('/s/:token', (c) => sharedPage(c, deps(c)))
pageRoutes.get('/s/*', (c) => sharedPage(c, deps(c)))
pageRoutes.get('/api/page-links', requireSession, listLinks)

pageRoutes.get('/api/pages', requireSession, (c) => {
  const s = c.get('services')
  // ?thread=<id>: one thread's pages only (a thread's Pages pane); none = every page. A shared attachment's copy is no page of its own.
  const thread = c.req.query('thread')
  if (thread !== undefined && !ThreadId.safeParse(thread).success) return c.json({ error: 'bad_request' }, 400)
  const ids = (
    thread === undefined
      ? s.db
          .prepare('select page_id from core_pages where source_media is null order by updated_at desc, page_id desc')
          .all()
      : s.db
          .prepare(
            'select page_id from core_pages where thread_id = ? and source_media is null order by updated_at desc, page_id desc',
          )
          .all(thread)
  ) as { page_id: string }[]
  return c.json({
    pages: ids.map((r) => pageInfo(s.db, r.page_id)).filter((p): p is PageInfoT => p !== null),
    used_bytes: pagesBytes(s),
    max_bytes: s.env.PAGES_MAX_MB * 1024 * 1024,
    max_pages: s.env.PAGES_MAX,
  })
})

pageRoutes.get('/api/pages/:id', requireSession, (c) => {
  const id = c.req.param('id')
  const info = PageId.safeParse(id).success ? pageInfo(c.get('services').db, id) : null
  return info ? c.json(info) : notFound(c)
})

type ActionType = PageOwnerActionT['type']

/**
 * A device-signed owner change, checked as the bug-report route checks its report: the session's own pinned, un-revoked
 * device signed it, it is fresh, it names the page in the path and an action this route takes, and its nonce is used once.
 */
async function ownerAction(c: Context<AppEnv>, want: ActionType): Promise<PageOwnerActionT | Response> {
  const services = c.get('services')
  const read = await readBodyWithDeadline(c, ACTION_MAX_BYTES)
  if (lateRequest(c) || (!read.ok && read.why === 'timeout')) return c.json({ error: 'request_timeout' }, 408)
  if (!read.ok) return c.json({ error: 'too_large' }, 413)
  let raw: unknown
  try {
    raw = JSON.parse(new TextDecoder().decode(read.body))
  } catch {
    return c.json({ error: 'bad_request' }, 400)
  }
  const parsed = PageOwnerAction.safeParse(raw)
  if (!parsed.success || parsed.data.type !== want || parsed.data.page_id !== c.req.param('id'))
    return c.json({ error: 'bad_request' }, 400)
  const a = parsed.data
  const session = getSession(c)
  if (!session?.deviceId || session.deviceId !== a.device_id) return c.json({ error: 'wrong_device' }, 403)
  const row = services.db
    .prepare('select pubkey_jwk from auth_devices where id = ? and pinned = 1 and revoked = 0')
    .get(a.device_id) as { pubkey_jwk: string } | undefined
  let jwk: unknown = null
  try {
    jwk = row ? JSON.parse(row.pubkey_jwk) : null
  } catch {
    jwk = null
  }
  if (!row || jwk === null || typeof jwk !== 'object') return c.json({ error: 'bad_signature' }, 401)
  if (!(await verifyOwnerFrame(raw as Record<string, unknown>, jwk as never)))
    return c.json({ error: 'bad_signature' }, 401)
  const now = services.clock.now()
  if (!signedTsFresh(a.ts, now)) return c.json({ error: 'stale' }, 400)
  const media = a.type === 'page.share' && a.scope === 'link' && MediaId.safeParse(a.page_id).success
  if (!media && !pageRow(services.db, a.page_id)) return notFound(c)
  if (!burnNonce(services.db, `page:${a.device_id}:${a.nonce}`, now)) return c.json({ error: 'replay' }, 409)
  return a
}

const actionGuard = [
  limitBody(() => ACTION_MAX_BYTES),
  idleBodyTimeout(undefined, undefined, { stopWhenBodyIn: true }),
  requireSession,
  requireCsrf,
] as const

pageRoutes.post('/api/pages/:id/share', ...actionGuard, async (c) => {
  const a = await ownerAction(c, 'page.share')
  if (a instanceof Response) return a
  if (a.type !== 'page.share') return c.json({ error: 'bad_request' }, 400)
  const s = c.get('services')
  const now = s.clock.now()
  const expires =
    a.expires_at === undefined
      ? now + PAGE_LIMITS.shareDefaultDays * DAY_MS
      : a.expires_at === null
        ? null
        : Date.parse(a.expires_at)
  if (expires !== null && expires <= now) return c.json({ error: 'bad_request' }, 400)
  if (a.scope === 'link') return makeLink(c, deps(c), a, now, expires)
  s.db
    .prepare(
      'insert into core_page_shares (page_id, scope, emails, shared_at, expires_at) values (?, ?, ?, ?, ?) on conflict (page_id) do update set scope = excluded.scope, emails = excluded.emails, shared_at = excluded.shared_at, expires_at = excluded.expires_at',
    )
    .run(a.page_id, a.scope, JSON.stringify(a.scope === 'org' ? [] : a.emails), now, expires)
  return c.json(pageInfo(s.db, a.page_id))
})

pageRoutes.post('/api/pages/:id/unshare', ...actionGuard, async (c) => {
  const a = await ownerAction(c, 'page.unshare')
  if (a instanceof Response) return a
  const s = c.get('services')
  if (a.type === 'page.unshare' && a.scope === 'link') stopLink(s, a.page_id)
  else s.db.prepare('delete from core_page_shares where page_id = ?').run(a.page_id)
  const info = pageInfo(s.db, a.page_id)
  prunePageCopies(s.db, s.env.DATA_DIR)
  return c.json(info)
})

pageRoutes.post('/api/pages/:id/current', ...actionGuard, async (c) => {
  const a = await ownerAction(c, 'page.current')
  if (a instanceof Response) return a
  if (a.type !== 'page.current') return c.json({ error: 'bad_request' }, 400)
  const s = c.get('services')
  const kept = s.db.prepare('select 1 from core_page_versions where page_id = ? and hash = ?').get(a.page_id, a.hash)
  if (!kept) return notFound(c)
  s.db
    .prepare('update core_pages set current_hash = ?, updated_at = ? where page_id = ?')
    .run(a.hash, s.clock.now(), a.page_id)
  return c.json(pageInfo(s.db, a.page_id))
})

pageRoutes.delete('/api/pages/:id', ...actionGuard, async (c) => {
  const a = await ownerAction(c, 'page.delete')
  if (a instanceof Response) return a
  deletePage(deps(c), a.page_id)
  return c.body(null, 204)
})

// The page's link: a small trusted page under the app's own policy that frames the page. Its `frame-src 'self'` is what
// stops the page from navigating itself to another site (PAGE_CSP cannot); it holds no script and no owner data. Phase 1:
// the owner's session only (the viewer shell, its banner and sign-in are phase 3).
// Its one inline script (the wrapper's listener for a link followed inside the page) is let in by its hash, nothing else.
const WRAPPER_SCRIPT_HASH = createHash('sha256').update(PAGE_WRAPPER_SCRIPT).digest('base64')
const wrapperCsp = (origin: string) =>
  appCsp(origin).replace("script-src 'self'", `script-src 'self' 'sha256-${WRAPPER_SCRIPT_HASH}'`)

pageRoutes.get('/p/:id', requireSession, (c) => {
  const id = c.req.param('id')
  const p = PageId.safeParse(id).success ? pageRow(c.get('services').db, id) : undefined
  if (!p) return notFound(c)
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>${escapeHtml(p.title)}</title></head><body style="margin:0"><iframe src="/p/${id}/frame" sandbox="${PAGE_SANDBOX_ATTR}" referrerpolicy="no-referrer" title="${escapeHtml(p.title)}" style="position:fixed;inset:0;width:100%;height:100%;border:0"></iframe><script>${PAGE_WRAPPER_SCRIPT}</script></body></html>`
  return c.body(html, 200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': wrapperCsp(c.get('services').env.PUBLIC_ORIGIN),
    'Cache-Control': 'private, no-store',
  })
})

// The page bytes, under the page policy: sandboxed, opaque origin, no network. The current version, or ?v=<a kept hash>.
pageRoutes.get('/p/:id/frame', requireSession, (c) => {
  const id = c.req.param('id')
  const d = deps(c)
  // only ever inside a frame (the link's wrapper, the app's SandboxedFrame): at the top it could navigate itself anywhere
  if (c.req.header('sec-fetch-dest') === 'document') return notFound(c)
  if (!PageId.safeParse(id).success) return notFound(c)
  const p = pageRow(d.db, id)
  const v = c.req.query('v')
  const hash = v === undefined ? p?.current_hash : PageHash.safeParse(v).success ? v : undefined
  const bytes = p && hash ? readVersion(d, id, hash) : null
  if (!bytes) return notFound(c)
  // The link script goes in at the start: a link followed inside the frame is opened outside it (csp.ts).
  return new Response(injectFrameLinkScript(new Uint8Array(bytes)), {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': PAGE_CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'private, no-store',
    },
  })
})

// The current version as a file: the bytes as they were published (no injected script), an attachment under the locked
// policy so it is inert even if a browser rendered it. The same lookup and the same 404 as the frame, minus ?v=.
const asciiName = (t: string) => `${t.replace(/[^\x20-\x7e]|["\\/:*?<>|]/g, '_').trim() || 'page'}.html`
pageRoutes.get('/p/:id/download', requireSession, (c) => {
  const id = c.req.param('id')
  const d = deps(c)
  if (!PageId.safeParse(id).success) return notFound(c)
  const p = pageRow(d.db, id)
  const bytes = p ? readVersion(d, id, p.current_hash) : null
  if (!p || !bytes) return notFound(c)
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Disposition': `attachment; filename="${asciiName(p.title)}"; filename*=UTF-8''${encodeURIComponent(`${p.title}.html`).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`,
      'Content-Security-Policy': LOCKED_PAGE_CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'private, no-store',
    },
  })
})
