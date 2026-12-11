import http from 'node:http';

/**
 * A stand-in for the web app's two sign-in screens, for local runs and browser tests only. The real screens belong to the UI.
 * It serves /sign-in (a password form that posts to the core), /choose-password (reads s and u from the fragment, keeps them in
 * sessionStorage, posts to the core) and a plain page for anything else. `referrerPolicy` lets a test serve the wrong policy on purpose.
 */
export function startStubWeb(port: number, o: { referrerPolicy?: string } = {}): Promise<http.Server> {
  const policy = o.referrerPolicy ?? 'same-origin';
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
  const html = (body: string) => `<!doctype html><meta charset="utf-8"><title>stub</title>${body}`;
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    res.setHeader('referrer-policy', policy); res.setHeader('content-type', 'text/html; charset=utf-8'); res.setHeader('cache-control', 'no-store');
    if (u.pathname === '/sign-in') {
      res.end(html(`<h1 id="t">Sign in</h1><p id="e">${esc(u.searchParams.get('e') ?? '')}</p>
<form method="post" action="/auth/password"><input name="username" id="username"><input name="password" id="password" type="password">
<input type="hidden" name="return_to" value="${esc(u.searchParams.get('return_to') ?? '')}"><button id="go">Sign in</button></form>`));
    } else if (u.pathname === '/choose-password') {
      res.end(html(`<h1 id="t">Choose a password</h1><p id="e">${esc(u.searchParams.get('e') ?? '')}</p>
<form method="post" action="/auth/set-password"><input type="hidden" name="secret" id="secret"><input name="password" id="password" type="password"><button id="go">Set</button></form>
<script>const p=new URLSearchParams(location.hash.slice(1));if(p.get('s'))sessionStorage.setItem('s',p.get('s'));document.getElementById('secret').value=sessionStorage.getItem('s')||'';</script>`));
    } else res.end(html(`<h1 id="t">Home</h1><p id="path">${esc(u.pathname)}</p>`));
  });
  return new Promise((r) => srv.listen(port, '127.0.0.1', () => r(srv)));
}
