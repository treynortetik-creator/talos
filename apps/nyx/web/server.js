// The server: the node adapter's own request handler (build/handler.js, its documented way to run it from your own entry) behind a small guard.
// Pages and data answers get their headers from src/hooks.server.ts. The answers the adapter gives before any hook runs (the hashed files, the favicon,
// /_app/version.json, and the 404 for a missing /_app/ file) never reach it, so the headers are set here, on every answer, by whoever answers.
// `npm start` runs this file, and so do both Playwright configs. It reads HOST and PORT, as the adapter's own entry does.
import http from 'node:http';
import { handler } from './build/handler.js';

const host = process.env.HOST ?? '0.0.0.0';
const port = Number(process.env.PORT ?? '3000');

// Set first; a header a later answer sets itself (the page's own CSP, say) replaces these.
const ALWAYS = {
  'referrer-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'",
};
const PLAIN_404 = { 'cache-control': 'private, no-store', 'content-security-policy': "default-src 'none'" };

/**
 * An address that is not there (the adapter's own 404 says "public, max-age=0") is the same plain 404 as every other: private, never stored, nothing allowed to load.
 * The head of an answer is sent by writeHead, or by the first write or end (Kit's answers with a body take that way), so all three look before it goes.
 */
function guard(res) {
  for (const [name, value] of Object.entries(ALWAYS)) res.setHeader(name, value);
  const fix = (status, headers) => {
    if (res.headersSent || status !== 404) return;
    const type = String((headers && Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1]) ?? res.getHeader('content-type') ?? '');
    if (type.includes('html')) return; // (a page's own 404 has been through the hook already)
    for (const [name, value] of Object.entries(PLAIN_404)) {
      res.setHeader(name, value);
      if (headers) for (const k of Object.keys(headers)) if (k.toLowerCase() === name) delete headers[k];
    }
  };
  for (const method of ['write', 'end']) {
    const original = res[method];
    res[method] = function (...args) {
      fix(res.statusCode);
      return original.apply(this, args);
    };
  }
  const writeHead = res.writeHead;
  res.writeHead = function (status, ...rest) {
    const given = rest.find((a) => a && typeof a === 'object' && !Array.isArray(a));
    fix(status, given);
    return writeHead.call(this, status, ...rest);
  };
}

const server = http.createServer((req, res) => {
  guard(res);
  handler(req, res, () => {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });
});
// An upload may take as long as the core allows (30 minutes): Node's default of 5 minutes for a whole request would cut a slow one off. Headers must still come promptly.
server.requestTimeout = 35 * 60_000;
server.headersTimeout = 60_000;
server.listen({ host, port }, () => console.log(`Listening on ${host}:${port}`));

const stop = () => {
  server.closeIdleConnections();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10_000).unref();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
