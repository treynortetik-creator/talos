// Starts the web app's own server.js unchanged, with one addition: GET /healthz answers 200 {"ok":true} before anything else sees the request.
// The web app does not have that page, and the core's /healthz belongs to the core (the edge sends /healthz nowhere public).
import http from 'node:http';

const create = http.createServer.bind(http);
http.createServer = (listener) => create((req, res) => {
  if (req.method === 'GET' && req.url === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return void res.end('{"ok":true}');
  }
  return listener(req, res);
});
await import('./server.js');
