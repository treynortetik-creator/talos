import { createHash, randomBytes } from 'node:crypto';
import type http from 'node:http';
import { withUser } from './db.ts';
import { type Deps, redirect, sendText, sessionOf, sha256 } from './deps.ts';
import { readBody } from './http.ts';
import { parseCookies } from './http.ts';
import { shortCookie, signValue, verifyValue } from './signed-cookie.ts';
import { LOOPBACK, redirectAllowed } from './oauth.ts';
import { lockOrgAccess } from './org-sign-in.ts';

// The Nyx look, from the web's design tokens (web/src/lib/tokens.css and base.css): the values are copied here, not imported, so the core needs
// nothing from web/. Dark is the web's default; a browser that asks for light gets the web's light look. The CSP below allows exactly this text
// by its sha256 (worked out from this same string), so the style and the policy can never drift apart.
const STYLE = `:root{color-scheme:dark;--bg:#0b1416;--panel:#0f1d20;--panel-2:#0c181b;--border:#16282c;--text:#e7eef0;--muted:#7d9398;--accent:#00adb4;--accent-ink:#04282b;--accent-hover:#2fc6cc;--edge:#5b767b;--warn:#f0a45c;--warn-tint:rgba(240,164,92,.14);--warn-border:rgba(240,164,92,.45);--logo-tile:#004548;--logo-moon:#00adb4;--font:system-ui,-apple-system,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif}
@media (prefers-color-scheme:light){:root{color-scheme:light;--bg:#f3f6f6;--panel:#fff;--panel-2:#eef3f3;--border:#e0e8e8;--text:#11292c;--muted:#587074;--accent:#007a80;--accent-ink:#fff;--accent-hover:#00666c;--edge:#6f8a8f;--warn:#8a4b0a;--warn-tint:rgba(176,96,20,.12);--warn-border:rgba(176,96,20,.45)}}
*,::before,::after{box-sizing:border-box}html{background:var(--bg);-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:400 1rem/1.5rem var(--font);overflow-wrap:anywhere}
main{max-width:720px;padding:40px max(48px,env(safe-area-inset-right)) 48px max(48px,env(safe-area-inset-left));display:grid;gap:24px;align-content:start}
h1,p{margin:0}.brand{display:flex;align-items:center;gap:8px;font:700 1.25rem/1.75rem var(--font)}.brand svg{flex:none}
h1{font:600 2rem/2.5rem var(--font)}.panel{background:var(--panel);border:1px solid var(--border);border-radius:8px;padding:24px;display:grid;gap:16px}
.label{font:700 .875rem/1.25rem var(--font);color:var(--muted)}.quiet{color:var(--muted)}.host{font:700 1.375rem/1.875rem var(--font);word-break:break-all}
.warn{background:var(--warn-tint);border:1px solid var(--warn-border);color:var(--warn);border-radius:8px;padding:16px 24px;font:700 1rem/1.5rem var(--font)}
.actions{display:flex;flex-wrap:wrap;gap:12px}button{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:8px 16px;font:700 1rem/1.375rem var(--font);cursor:pointer;background:var(--panel);color:var(--text);border:1px solid var(--edge);border-radius:8px}
button:hover{background:var(--panel-2)}button.go{background:var(--accent);color:var(--accent-ink);border-color:var(--accent)}button.go:hover{background:var(--accent-hover);border-color:var(--accent-hover)}
:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
@media (max-width:699.98px){main{padding:24px max(16px,env(safe-area-inset-right)) 48px max(16px,env(safe-area-inset-left))}h1{font-size:1.625rem;line-height:2.125rem}.panel{padding:16px}.actions button{flex:1 1 100%}}`;
const STYLE_HASH = `'sha256-${createHash('sha256').update(STYLE).digest('base64')}'`;

/** The consent page and its error page share these: they never frame, never leak a referrer cross-origin, and carry no form-action (a form-action would block the redirect back to the client). */
export const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': `default-src 'none'; style-src ${STYLE_HASH}; frame-ancestors 'none'; base-uri 'none'`,
  'x-frame-options': 'DENY',
  'cache-control': 'no-store',
  'referrer-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
};
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
// The brand mark (web/src/lib/ui/Logo.svelte): a crescent on a rounded square, beside the name. Inline SVG, so nothing is fetched.
const BRAND = '<p class="brand"><svg width="26" height="26" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect width="24" height="24" rx="5.5" fill="var(--logo-tile)"/><path d="M16.6 13.9A5.6 5.6 0 1 1 10.2 7.1a4.6 4.6 0 0 0 6.4 6.8z" fill="var(--logo-moon)"/></svg>Nyx</p>';
const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${STYLE}</style></head><body><main>${BRAND}${body}</main></body></html>`;

/** One page for every refusal: wrong browser, wrong session, expired, used, unknown. It says nothing about which. */
export function startAgain(res: http.ServerResponse, extra: Record<string, string | string[]> = {}) {
  res.writeHead(400, { ...PAGE_HEADERS, ...extra });
  res.end(page('Start again', '<h1>Start again from your app</h1><p>This approval link is not valid here.</p>'));
}

export const SCOPE_WORDS: Record<string, string> = {
  nyx: 'Read and write your pages',
  'pages:read': 'Search and open pages you can read',
  'chart:read': 'See the titles of pages you can read',
};
export const scopeWords = (scope: string) => scope.split(' ').map((s) => SCOPE_WORDS[s] ?? s).join('; ');

/** Where the person goes back to, as the page says it: a loopback http redirect (any port) is "localhost (this computer)", one line, no port; any
 *  other address is its host, as it is (with its port, if it has one). Loopback means what redirectAllowed means: http, a LOOPBACK host, and the
 *  address written exactly as URL parsing gives it back, so a spelling the parser rewrites (127.1, 0x7f000001, LOCALHOST) is never "this computer". */
export function returnHost(redirectUri: string): string {
  const u = new URL(redirectUri);
  return u.protocol === 'http:' && LOOPBACK.has(u.hostname) && redirectUri === u.href ? 'localhost (this computer)' : u.host;
}

const REQ_RE = /^[A-Za-z0-9_-]{20,64}$/;
export const newReqId = () => randomBytes(32).toString('base64url');

export function authzCookieValue(d: Deps, req: string, nonce: string) {
  return shortCookie(d.authz.name, signValue(d.cookieKey, 'authz', { req, n: nonce }, 10 * 60_000, d.clock), d.authz.secure, 600);
}
const clearAuthz = (d: Deps) => shortCookie(d.authz.name, '', d.authz.secure, 0);

/** The nonce hash of the authorize cookie, if the browser holds a valid one for this req. */
function nonceFor(d: Deps, req: http.IncomingMessage, reqId: string): Buffer | null {
  const c = verifyValue(d.cookieKey, 'authz', parseCookies(req.headers.cookie).get(d.authz.name), d.clock);
  return c && c.req === reqId && typeof c.n === 'string' ? sha256(c.n) : null;
}

export const signInUrl = (reqId: string) => `/sign-in?return_to=${encodeURIComponent(`/oauth/consent?req=${reqId}`)}`;

const q = async <T>(d: Deps, fn: Parameters<typeof withUser<T>>[2]) => withUser(d.pool, null, fn);

export async function handleConsent(d: Deps, req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'POST') return sendText(res, 405, 'Method not allowed', { allow: 'GET, POST' });
  if (req.method === 'POST') {
    // A cookie write: the Origin must be this site's, checked before anything is read or changed.
    if (req.headers.origin !== d.origin) return sendText(res, 403, 'Forbidden');
    let form: URLSearchParams;
    try {
      const ct = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      const raw = await readBody(req, 4096);
      if (ct !== 'application/x-www-form-urlencoded') return sendText(res, 415, 'Unsupported media type');
      form = new URLSearchParams(raw.toString('utf8'));
    } catch { return sendText(res, 413, 'Too large'); }
    const reqId = form.get('req') ?? '';
    const decision = form.get('decision');
    const sess = await sessionOf(d, req);
    const nonce = REQ_RE.test(reqId) ? nonceFor(d, req, reqId) : null;
    if (!sess || !nonce || (decision !== 'approve' && decision !== 'deny')) return startAgain(res);
    const code = randomBytes(32).toString('base64url');
    const row = await q(d, async c => {
      if (d.oidc) {
        await lockOrgAccess(c);
        const session = await c.query('select nyx.session_lookup($1) as uid', [sess.hash]);
        if (session.rows[0].uid !== sess.userId) return undefined;
      }
      return (await c.query('select * from nyx.oauth_request_decide($1,$2,$3,$4,$5,$6)',
        [reqId,nonce,sess.hash,sess.userId,decision === 'approve',sha256(code)])).rows[0] as { redirect_uri:string; state:string|null } | undefined;
    });
    if (!row || !redirectAllowed(row.redirect_uri, d.relayCallbacks)) return startAgain(res, { 'set-cookie': clearAuthz(d) });
    const to = new URL(row.redirect_uri);
    if (decision === 'approve') to.searchParams.set('code', code); else to.searchParams.set('error', 'access_denied');
    if (row.state) to.searchParams.set('state', row.state);
    to.searchParams.set('iss', d.issuer);
    return redirect(res, 303, to.href, { 'set-cookie': clearAuthz(d) });
  }

  const reqId = url.searchParams.get('req') ?? '';
  if (!REQ_RE.test(reqId)) return startAgain(res);
  const sess = await sessionOf(d, req);
  if (!sess) return redirect(res, 302, signInUrl(reqId));
  const nonce = nonceFor(d, req, reqId);
  if (!nonce) return startAgain(res);
  const r = await q(d, async (c) => (await c.query('select * from nyx.oauth_request_open($1,$2,$3)', [reqId, nonce, sess.hash])).rows[0] as { client_name: string; redirect_uri: string; scope: string } | undefined);
  const name = r && await q(d, async (c) => (await c.query('select nyx.user_display($1) as n', [sess.userId])).rows[0].n as string | null);
  if (!r || !name || !redirectAllowed(r.redirect_uri, d.relayCallbacks)) return startAgain(res);
  res.writeHead(200, PAGE_HEADERS);
  res.end(page('Approve a connection', `<h1>Connect an app to Nyx</h1>
<div class="panel">
<p>Signed in as <strong>${esc(name)}</strong></p>
<p>App name: <strong>${esc(r.client_name)}</strong> <em class="quiet">(the app chose this name itself)</em></p>
<div><p>After you approve, you go back to:</p><p class="host">${esc(returnHost(r.redirect_uri))}</p></div>
<p>It will be able to: <strong>${esc(scopeWords(r.scope))}</strong></p>
</div>
<p class="warn">Only approve if you started connecting ${d.relayCallbacks.includes(r.redirect_uri) ? 'this app' : 'Claude'} yourself just now.</p>
<form method="post" action="/oauth/consent" class="actions"><input type="hidden" name="req" value="${esc(reqId)}"><button class="go" type="submit" name="decision" value="approve">Approve</button><button type="submit" name="decision" value="deny">Deny</button></form>`));
}
