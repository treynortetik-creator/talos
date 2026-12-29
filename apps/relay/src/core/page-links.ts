import { randomBytes } from 'node:crypto'
import {
  injectFrameLinkScript,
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
} from '@talos-app/protocol'
import type { Context } from 'hono'
import type { AppEnv, RelayServices } from '../services.ts'
import { readBodyWithDeadline } from './body-guard.ts'
import { openJson, sealJson } from './crypto.ts'
import { APP_PERMISSIONS_POLICY } from './index.ts'
import { hashPassword, lookup, unlock } from './page-password.ts'
import { type Caps, type Deps, pageRow, publishPage, readVersion } from './pages-store.ts'
import { findRuntime, runtimeOf } from './runtime.ts'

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
    .prepare(`select l.*, p.source_media from core_page_links l join core_pages p using(page_id)
    where l.expires_at is null or l.expires_at > ? order by l.shared_at desc`)
    .all(s.clock.now()) as Row[]
  return c.json(
    rows.map((r) => details(s, r)),
    200,
    { 'Cache-Control': 'no-store' },
  )
}

export async function makeLink(c: Context<AppEnv>, d: Deps, a: LinkAction, now: number, expires: number | null) {
  const s = c.get('services')
  if (!s.env.PUBLIC_PAGE_LINKS) return c.notFound()
  const password_hash = a.password ? await hashPassword(a.password) : null
  if (findRuntime(s)?.store.deleted.has(a.thread_id)) return c.notFound()
  if (a.edit_link) {
    const row = d.db
      .prepare(`select l.*, p.source_media from core_page_links l join core_pages p using(page_id)
      where page_id = ? and p.thread_id = ? and l.hash = ? and (expires_at is null or expires_at > ?)`)
      .get(a.page_id, a.thread_id, a.version, d.clock.now()) as Row | undefined
    if (!row || sha256Hex(details(s, row).url) !== a.edit_link) return c.json({ error: 'changed' }, 409)
    const token = openJson<string>(s.crypto, row.sealed_token, `page-link:${row.page_id}`)
    d.db
      .prepare("update core_page_links set password_hash = ?, token_hash = ?, tries = '[]' where page_id = ?")
      .run(password_hash, lookup(token, !!password_hash), row.page_id)
    return c.json(details(s, { ...row, password_hash }), 200, { 'Cache-Control': 'no-store' })
  }
  let id = a.page_id
  if (MediaId.safeParse(id).success) {
    const rt = runtimeOf(s)
    const row = rt.store.getMediaRow(id)
    if (!row) return c.json({ error: 'gone' }, 410)
    if (row.mime !== 'text/html' || row.app_csp || row.app_csp_bad) return c.notFound()
    if (row.evicted) return c.json({ error: 'gone' }, 410)
    if (row.size > PAGE_LIMITS.versionBytes) return c.json({ error: 'too_large' }, 413)
    const data = rt.media.read(id)
    if (!data) return c.json({ error: 'gone' }, 410)
    if (sha256Hex(data.bytes) !== a.version) return c.json({ error: 'changed' }, 409)
    const copy = d.db.prepare('select page_id from core_pages where source_media = ?').get(id) as
      | { page_id: string }
      | undefined
    if (copy) id = copy.page_id
    else {
      const title = PageTitle.safeParse(row.name)
      const out = publishPage(
        d,
        { thread_id: a.thread_id, title: title.success ? title.data : 'Page' },
        data.bytes,
        pageCaps(s),
        id,
      )
      if (out.kind !== 'ok') return c.json(PAGES_FULL, 507)
      id = out.page_id
    }
  }
  const p = pageRow(d.db, id)
  if (!p || p.thread_id !== a.thread_id) return c.notFound()
  if (p.current_hash !== a.version) return c.json({ error: 'changed' }, 409)
  const token = randomBytes(32).toString('base64url')
  const sealed = sealJson(s.crypto, token, `page-link:${id}`)
  d.db
    .prepare(`insert or replace into core_page_links (page_id, hash, title, token_hash, sealed_token, shared_at, expires_at, password_hash)
     values (?,?,?,?,?,?,?,?)`)
    .run(id, a.version, p.title, lookup(token, !!password_hash), sealed, now, expires, password_hash)
  return c.json(
    details(s, { ...p, password_hash, hash: a.version, sealed_token: sealed, shared_at: now, expires_at: expires }),
    200,
    {
      'Cache-Control': 'no-store',
    },
  )
}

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
  const bytes = readVersion(d, r.page_id, r.hash)
  if (!bytes) return missing()
  // Keep untrusted scripts out of the top window. The parent's default-src blocks frame navigation off the page.
  const html = new TextDecoder().decode(injectFrameLinkScript(bytes))
  const srcdoc = html.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
  return c.html(
    `${head}${pageTitle(html)}<iframe title="Shared page" sandbox="${PAGE_SANDBOX_ATTR}" referrerpolicy="no-referrer" style="position:fixed;inset:0;width:100%;height:100%;border:0" srcdoc="${srcdoc}"></iframe><script>${openLink}</script>`,
  )
}
