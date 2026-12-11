// A test-only stand-in for the edge (the reverse proxy in front of a real deployment). Not shipped.
// Those exact /auth paths go to the core, everything else to the web app. The tests talk to this address only: it is NYX_PUBLIC_URL.
import http from 'node:http';

const FRONT = Number(process.env.FRONT_PORT ?? 44942);
const WEB = Number(process.env.WEB_PORT ?? 44941);
const WEB_OFF = Number(process.env.WEB_OFF_PORT ?? 44943);
const WEB_HISTORY = Number(process.env.WEB_HISTORY_PORT ?? 44944);
const WEB_GRAPH_OFF = Number(process.env.WEB_GRAPH_OFF_PORT ?? 44945);
const CORE = Number(process.env.CORE_PORT ?? 44940);
/** Which web app answers: the plain one (Reviews on, History off: the default), the one with NYX_REVIEWS=off (POST /__front/web?to=off), the one with NYX_HISTORY=on (to=history), or the one with NYX_GRAPH=off (to=graphoff). */
let web = WEB;
const TO_CORE = new Set(['/auth/password', '/auth/set-password', '/auth/check-link', '/auth/google', '/auth/sign-out', '/auth/dev']);

// Like the edge, the front drops what a browser must never be able to say for itself: where the request came from (Forwarded, X-Forwarded-*, X-Real-IP) and anything
// of the edge's own to the core (Nyx-*). Neither the web app nor the core ever sees them from a browser. /__front/seen lists what was passed on (for the test of it).
const STRIPPED = /^(forwarded|x-forwarded-.*|x-real-ip|nyx-.*)$/i;
const seen: { path: string; headers: string[] }[] = [];

http
  .createServer((req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://front');
    if (pathname === '/__front') {
      res.writeHead(200);
      return void res.end('ok');
    }
    if (pathname === '/__front/web') {
      const to = new URL(req.url ?? '/', 'http://front').searchParams.get('to');
      web = to === 'off' ? WEB_OFF : to === 'history' ? WEB_HISTORY : to === 'graphoff' ? WEB_GRAPH_OFF : WEB;
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({ web: web === WEB ? 'on' : web === WEB_OFF ? 'off' : web === WEB_GRAPH_OFF ? 'graphoff' : 'history' }));
    }
    if (pathname === '/__front/seen') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify(seen));
    }
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !STRIPPED.test(name)));
    seen.push({ path: pathname, headers: Object.keys(headers) });
    if (seen.length > 200) seen.shift();
    const up = http.request({ host: '127.0.0.1', port: TO_CORE.has(pathname) ? CORE : web, method: req.method, path: req.url, headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(up);
  })
  .listen(FRONT, '127.0.0.1');
