import { randomBytes } from 'node:crypto'
import type { HttpBindings } from '@hono/node-server'
import {
  type BridgePageLinksT,
  injectFrameLinkScript,
  LOCKED_PAGE_CSP,
  MediaId,
  OPEN_LINK_MESSAGE,
  PAGE_CSP,
  PAGE_LIMITS,
  PAGE_SANDBOX_ATTR,
  PAGES_FULL,
  type PageLinkT,
  type PageOwnerActionT,
  PageTitle,
  sha256Hex,
  sharedFilePage,
} from '@talos-app/protocol'
import type { Context } from 'hono'
import type { AppEnv, RelayServices } from '../services.ts'
import { readBodyWithDeadline } from './body-guard.ts'
import { openJson, sealJson } from './crypto.ts'
import { APP_PERMISSIONS_POLICY, ipOf } from './index.ts'
import { dispositionHeader } from './media.ts'
import { hashPassword, lookup, unlock } from './page-password.ts'
import {
  type Caps,
  type Deps,
  pageRow,
  prunePageCopies,
  publishPage,
  readVersion,
  versionBytes,
} from './pages-store.ts'
import { findRuntime, runtimeOf } from './runtime.ts'
import { burnNonce } from './signed-nonce.ts'
import { pageGate, SMALL_PAGE_BYTES } from './upload-gate.ts'

type LinkAction = Extract<PageOwnerActionT, { type: 'page.share'; scope: 'link' }>
type Row = {
  page_id: string
  source_media: string | null
  title: string
  hash: string
  password_hash: Buffer | null
  sealed_token: Buffer
  shared_at: number
  expires_at: number | null
}

export const pageCaps = (s: RelayServices): Caps => ({
  maxBytes: s.env.PAGES_MAX_MB * 1024 * 1024,
  maxPages: s.env.PAGES_MAX,
  roomFor: (n) => findRuntime(s)?.media.roomFor(n) ?? true,
})

function details(s: RelayServices, r: Row): PageLinkT {
  const token = openJson<string>(s.crypto, r.sealed_token, `page-link:${r.page_id}`)
  return {
    ...(r.password_hash && { protected: true as const }),
    page_id: r.page_id,
    media_id: r.source_media,
    title: r.title,
    version: r.hash,
    url: `${s.env.PUBLIC_ORIGIN}/s/${token}`,
    shared_at: new Date(r.shared_at).toISOString(),
    expires_at: r.expires_at === null ? null : new Date(r.expires_at).toISOString(),
  }
}

export function listLinks(c: Context<AppEnv>) {
  const s = c.get('services')
  if (!s.env.PUBLIC_PAGE_LINKS) return c.notFound()
  const rows = s.db
    .prepare(`${LINK_ROW} where l.expires_at is null or l.expires_at > ? order by l.shared_at desc`)
    .all(s.clock.now()) as Row[]
  return c.json(
    rows.map((r) => details(s, r)),
    200,
    { 'Cache-Control': 'no-store' },
  )
}

type Refused = { status: 404 | 409 | 410 | 413 | 507; body: { error: string; message?: string } }
const no = (status: Refused['status'], error: string): Refused => ({ status, body: { error } })
const LINK_ROW = 'select l.*, p.source_media from core_page_links l join core_pages p using(page_id)'
/** How long a card's yes counts as used: asked again after its link was turned off, it makes no new one. */
const YES_KEEP_MS = 30 * 86_400_000

export async function makeLink(c: Context<AppEnv>, d: Deps, a: LinkAction, now: number, expires: number | null) {
  const s = c.get('services')
  if (!s.env.PUBLIC_PAGE_LINKS) return c.notFound()
  const out = await createLink(s, d, a, now, expires)
  if (!('status' in out)) return c.json(out, 200, { 'Cache-Control': 'no-store' })
  return out.status === 404 ? c.notFound() : c.json(out.body, out.status)
}

/** One link to one version of a page, or of a file in a chat (its media ID; the relay keeps a copy while it is shared). `once`: see BridgePageLinks. */
async function createLink(
  s: RelayServices,
  d: Deps,
  a: Pick<LinkAction, 'page_id' | 'thread_id' | 'version' | 'password' | 'edit_link'>,
  now: number,
  expires: number | null,
  once: string | null = null,
): Promise<PageLinkT | Refused> {
  const password_hash = a.password ? await hashPassword(a.password) : null
  if (findRuntime(s)?.store.deleted.has(a.thread_id)) return no(404, 'not_found')
  if (a.edit_link) {
    const row = d.db
      .prepare(
        `${LINK_ROW} where page_id = ? and p.thread_id = ? and l.hash = ? and (expires_at is null or expires_at > ?)`,
      )
      .get(a.page_id, a.thread_id, a.version, d.clock.now()) as Row | undefined
    if (!row || sha256Hex(details(s, row).url) !== a.edit_link) return no(409, 'changed')
    const token = openJson<string>(s.crypto, row.sealed_token, `page-link:${row.page_id}`)
    d.db
      .prepare("update core_page_links set password_hash = ?, token_hash = ?, tries = '[]' where page_id = ?")
      .run(password_hash, lookup(token, !!password_hash), row.page_id)
    return details(s, { ...row, password_hash })
  }
  if (once) {
    const made = d.db.prepare(`${LINK_ROW} where l.made_for = ? and p.thread_id = ?`).get(once, a.thread_id)
    if (made) return details(s, made as Row)
  }
  let id = a.page_id
  if (MediaId.safeParse(id).success) {
    const rt = runtimeOf(s)
    const row = rt.store.getMediaRow(id)
    if (!row) return no(410, 'gone')
    if (row.app_csp || row.app_csp_bad) return no(404, 'not_found')
    if (row.evicted) return no(410, 'gone')
    if (row.size > PAGE_LIMITS.versionBytes) return no(413, 'too_large')
    const data = rt.media.read(id)
    if (!data) return no(410, 'gone')
    if (sha256Hex(data.bytes) !== a.version) return no(409, 'changed')
    const copy = d.db.prepare('select page_id from core_pages where source_media = ?').get(id) as
      | { page_id: string }
      | undefined
    if (copy) id = copy.page_id
    else {
      const html = row.mime === 'text/html'
      const title = PageTitle.safeParse(row.name)
      const out = publishPage(
        d,
        { thread_id: a.thread_id, title: title.success ? title.data : html ? 'Page' : 'File' },
        data.bytes,
        pageCaps(s),
        id,
        html ? null : row.mime,
      )
      if (out.kind !== 'ok') return { status: 507, body: PAGES_FULL }
      id = out.page_id
    }
  }
  const p = pageRow(d.db, id)
  if (!p || p.thread_id !== a.thread_id) return no(404, 'not_found')
  if (p.current_hash !== a.version) return no(409, 'changed')
  const token = randomBytes(32).toString('base64url')
  const sealed = sealJson(s.crypto, token, `page-link:${id}`)
  const made = d.db.transaction(() => {
    if (once && !burnNonce(d.db, `page-link:${once}`, now, YES_KEEP_MS)) return false
    d.db
      .prepare(`insert or replace into core_page_links
        (page_id, hash, title, token_hash, sealed_token, shared_at, expires_at, password_hash, made_for)
        values (?,?,?,?,?,?,?,?,?)`)
      .run(id, a.version, p.title, lookup(token, !!password_hash), sealed, now, expires, password_hash, once)
    return true
  })()
  if (!made) return no(410, 'ended')
  return details(s, { ...p, password_hash, hash: a.version, sealed_token: sealed, shared_at: now, expires_at: expires })
}

export function stopLink(s: RelayServices, id: string) {
  const n = s.db.prepare('delete from core_page_links where page_id = ?').run(id).changes
  prunePageCopies(s.db, s.env.DATA_DIR)
  return n > 0
}

/** The Mac's own call about one thread's links (protocol BridgePageLinks). Never 404, which says the relay is too old to know the route. */
export async function bridgeLinks(c: Context<AppEnv>, d: Deps, a: BridgePageLinksT) {
  const s = c.get('services')
  c.header('Cache-Control', 'no-store')
  if (!s.env.PUBLIC_PAGE_LINKS) return c.json({ error: 'off' }, 403)
  const now = d.clock.now()
  if (a.action === 'make') {
    const expires = a.ends_days ? now + a.ends_days * 86_400_000 : null
    const out = await createLink(s, d, a, now, expires, a.once)
    if (!('status' in out)) return c.json(out)
    return c.json(out.body, out.status === 404 ? 410 : out.status)
  }
  const page = a.page_id ? pageRow(d.db, a.page_id) : undefined
  if (a.page_id && page?.thread_id !== a.thread_id) return c.json({ error: 'not_found' }, 410)
  if (a.action === 'stop') return c.json({ stopped: stopLink(s, a.page_id) })
  const rows = d.db
    .prepare(`${LINK_ROW} where p.thread_id = ? and (expires_at is null or expires_at > ?) order by l.shared_at desc`)
    .all(a.thread_id, now) as Row[]
  return c.json({
    links: rows.map((r) => details(s, r)),
    ...(page && { page: { title: page.title, version: page.current_hash } }),
  })
}

const FILE_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"
const head = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
const openLink = `(function(){
var frame=document.querySelector('iframe');
addEventListener('message',function(e){
if(e.source!==frame.contentWindow||document.activeElement!==frame)return;
if(!navigator.userActivation||!navigator.userActivation.isActive)return;
var d=e.data;
if(!d||d.type!=='${OPEN_LINK_MESSAGE}'||typeof d.href!=='string')return;
var u;try{u=new URL(d.href)}catch(x){return}
if(u.protocol==='https:'||u.protocol==='http:'||u.protocol==='mailto:')location.href=u.href;
});
})();`

export const escapeHtml = (t: string) =>
  t.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] as string)

function pageTitle(html: string): string {
  // Skip comments, embedded code and images with titles of their own.
  const tags = /<!--|<(title|script|style|svg|template|textarea)(?:\s[^<>]*)?>/gi
  for (let tag = tags.exec(html); tag; tag = tags.exec(html)) {
    const name = tag[1]?.toLowerCase()
    const close = name ? new RegExp(`</${name}\\s*>`, 'gi') : /-->/g
    close.lastIndex = tags.lastIndex
    const end = close.exec(html)
    if (!end) break
    if (name === 'title') {
      const text = html.slice(tags.lastIndex, end.index).trim()
      const title = /^.{0,200}/su.exec(text)?.[0]
      // Keep character references from the original title intact.
      return title ? `<title>${escapeHtml(title).replace(/&amp;((?:#\d+|#x[\da-f]+|[a-z]\w*);)/gi, '&$1')}</title>` : ''
    }
    tags.lastIndex = close.lastIndex
  }
  return ''
}

const sizeText = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`

/** A shared file. Only a real PDF opens in the browser, as a PDF; anything else is a page with a button, and its bytes only ever a download. */
function sharedFile(c: Context<AppEnv>, name: string, mime: string, bytes: Uint8Array) {
  const download = c.req.query('download') !== undefined
  const pdf = mime === 'application/pdf' && new TextDecoder().decode(bytes.subarray(0, 5)) === '%PDF-'
  c.header('X-Content-Type-Options', 'nosniff')
  if (!download && !pdf) {
    c.header('Content-Security-Policy', FILE_PAGE_CSP)
    return c.html(sharedFilePage(escapeHtml(name), sizeText(bytes.length)))
  }
  c.header('Content-Security-Policy', download ? LOCKED_PAGE_CSP : FILE_PAGE_CSP)
  c.header('Content-Disposition', dispositionHeader(download ? 'attachment' : 'inline', name))
  c.header('Content-Type', pdf ? 'application/pdf' : 'application/octet-stream')
  return c.body(bytes as Uint8Array<ArrayBuffer>)
}

export async function sharedPage(c: Context<AppEnv>, d: Deps) {
  c.header('X-Robots-Tag', 'noindex, nofollow')
  c.header('Referrer-Policy', 'no-referrer')
  c.header('Cache-Control', 'no-store')
  c.header('Content-Security-Policy', PAGE_CSP)
  c.header('Permissions-Policy', APP_PERMISSIONS_POLICY)
  // No limit on misses: a token of 256 bits can't be guessed, and visitors behind one address must not block each other.
  const missing = () => c.html(`${head}<p>This page isn't shared anymore.</p>`, 404)
  if (!c.get('services').env.PUBLIC_PAGE_LINKS) return missing()
  const token = /^\/s\/([\w-]{43})$/.exec(c.req.path)?.[1]
  if (!token) return missing()
  let password: string | undefined
  if (c.req.method === 'POST') {
    const read = await readBodyWithDeadline(c, 4096)
    if (!read.ok) return missing()
    password = new URLSearchParams(new TextDecoder().decode(read.body)).get('password') ?? ''
  }
  const r = d.db
    .prepare('select * from core_page_links where token_hash in (?, ?) and (expires_at is null or expires_at > ?)')
    .get(lookup(token, false), lookup(token, true), d.clock.now()) as
    | (Row & { token_hash: string; tries: string })
    | undefined
  if (!r) return missing()
  if (r.password_hash) {
    const answer = await unlock(c, d, { ...r, password_hash: r.password_hash }, password)
    if (answer) return answer
  } else if (password !== undefined) return c.redirect(c.req.path, 303)
  // The handler returns before Node finishes sending. A direct app.request() has no socket to wait for.
  const outgoing = (c.env as HttpBindings | undefined)?.outgoing
  if (outgoing) {
    if (outgoing.destroyed || outgoing.writableFinished) return missing()
    if (versionBytes(d, r.page_id, r.hash) >= SMALL_PAGE_BYTES) {
      const release = pageGate(c.get('services')).enter(ipOf(c))
      if (!release) return c.text('Try again in a moment.', 503, { 'Retry-After': '5' })
      outgoing.once('finish', release)
      outgoing.once('close', release)
    }
    // A visitor who went away without a word gives the place back: nothing taken for a minute ends the send.
    outgoing.setTimeout(60_000)
  }
  const bytes = readVersion(d, r.page_id, r.hash)
  if (!bytes) return missing()
  const file = pageRow(d.db, r.page_id)?.file_mime
  return file ? sharedFile(c, r.title, file, bytes) : sharedHtml(c, bytes)
}

// Keep scripts inside the sandbox. Escape srcdoc as the socket drains so we never hold a full expanded copy.
function sharedHtml(c: Context<AppEnv>, bytes: Uint8Array) {
  const page = injectFrameLinkScript(bytes)
  const title = pageTitle(new TextDecoder().decode(page))
  const decoder = new TextDecoder()
  let at = 0
  const body = new ReadableStream<Uint8Array>({
    start(out) {
      out.enqueue(
        Buffer.from(
          `${head}${title}<iframe title="Shared page" sandbox="${PAGE_SANDBOX_ATTR}" referrerpolicy="no-referrer" style="position:fixed;inset:0;width:100%;height:100%;border:0" srcdoc="`,
        ),
      )
    },
    pull(out) {
      const part = page.subarray(at, at + 64 * 1024)
      at += part.length
      const text = decoder.decode(part, { stream: at < page.length })
      out.enqueue(Buffer.from(text.replaceAll('&', '&amp;').replaceAll('"', '&quot;')))
      if (at === page.length) {
        out.enqueue(Buffer.from(`"></iframe><script>${openLink}</script>`))
        out.close()
      }
    },
  })
  return c.body(body, 200, { 'Content-Type': 'text/html; charset=UTF-8' })
}
