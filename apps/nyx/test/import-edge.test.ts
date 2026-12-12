// The edge (a real Caddy) for the one-time import upload: POST /upload/import/<token> reaches the core with a 200 MB body cap, every other path keeps
// its cap, odd paths do not reach it, and the token is never written to the edge's logs.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type net from 'node:net';
import { Readable } from 'node:stream';
import { type Edge, raw, readErrLog, readLog, startCaddy } from './edge-helpers.ts';

const MiB = 1024 * 1024;
let core: http.Server; let corePort = 0; let web: http.Server; let webPort = 0;
let dev: Edge, prod: Edge;
const seen: { url: string; bytes: number; headers: http.IncomingHttpHeaders; who: string }[] = [];
const server = (who: string) => http.createServer((req, res) => {
  let bytes = 0;
  req.on('data', (c) => { bytes += c.length; });
  req.on('end', () => { seen.push({ url: req.url!, bytes, headers: req.headers, who }); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ who, bytes })); });
});
const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));
beforeAll(async () => {
  core = server('core'); web = server('web');
  corePort = await listen(core); webPort = await listen(web);
  const env = { NYX_CORE_ADDR: `127.0.0.1:${corePort}`, NYX_WEB_ADDR: `127.0.0.1:${webPort}`, NYX_EDGE_KEY: 'the-real-edge-key', NYX_PUBLIC_HOST: 'nyx.example.com' };
  dev = await startCaddy('Caddyfile.dev', env); prod = await startCaddy('Caddyfile', env);
});
afterAll(async () => { await dev?.stop(); await prod?.stop(); core.closeAllConnections(); web.closeAllConnections(); core.close(); web.close(); });

const TOKEN = '3f1c2b9e-77a4-4d51-9a4e-2f0b7c1d8e55.' + 'A'.repeat(43);
const path = `/upload/import/${TOKEN}`;
/** POST `size` bytes (zeros) without holding them in memory. */
const post = (port: number, p: string, size: number) => new Promise<{ status: number; body: string }>((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'content-length': String(size), 'content-type': 'multipart/form-data; boundary=x' } }, (r) => { let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => resolve({ status: r.statusCode!, body: b })); });
  req.on('error', reject);
  let sent = 0; const chunk = Buffer.alloc(64 * 1024);
  Readable.from((function* () { while (sent < size) { const n = Math.min(chunk.length, size - sent); sent += n; yield chunk.subarray(0, n); } })()).pipe(req);
});

describe('the upload path through the edge', () => {
  it('POST /upload/import/<token> reaches the core: no cookie, the edge\'s own key and client address, the token path intact', async () => {
    for (const e of [dev, prod]) {
      const r = await raw(e.port, path, { method: 'POST', body: 'hello', headers: { cookie: 'nyx_dev=1', 'nyx-edge-key': 'visitor', 'x-forwarded-for': '6.6.6.6' } });
      expect(r.status).toBe(200); expect(JSON.parse(r.body).who).toBe('core');
      const s = seen[seen.length - 1];
      expect(s.url).toBe(path); expect(s.headers.cookie).toBeUndefined();
      expect(s.headers['nyx-edge-key']).toBe('the-real-edge-key'); expect(s.headers['nyx-client-ip']).toBe('127.0.0.1'); expect(JSON.stringify(s.headers)).not.toContain('6.6.6.6');
    }
  });
  it('the body cap is 200 MB for this path only: 199 MB goes through, 200 MB and a byte is refused at the edge, the core never sees it', async () => {
    const n = seen.length;
    const ok = await post(prod.port, path, 199 * MiB);
    expect(ok.status).toBe(200); expect(JSON.parse(ok.body)).toEqual({ who: 'core', bytes: 199 * MiB });
    const edge = await post(prod.port, path, 200 * MiB + 1).catch((e) => ({ status: 0, body: String(e) }));
    expect([413, 0]).toContain(edge.status); // Caddy answers 413 at once, or hangs up as the body still arrives
    expect(seen.length).toBe(n + 1);
  });
  it('every other path keeps its own cap: 1 MB overall, 4 KB for the password posts, and a GET of the upload path goes to the web app', async () => {
    expect((await post(prod.port, '/token', 2 * MiB)).status).toBe(413);
    expect((await post(prod.port, '/team', 2 * MiB)).status).toBe(413);
    expect((await post(dev.port, '/token', 2 * MiB)).status).toBe(413);
    expect((await post(prod.port, '/auth/password', 5000)).status).toBe(413);
    expect((await post(prod.port, '/upload/import', 2 * MiB)).status).toBe(413); // not the exact path: the general cap
    expect(JSON.parse((await raw(prod.port, path)).body).who).toBe('web');
    expect(JSON.parse((await raw(prod.port, path, { method: 'PUT', body: 'x' })).body).who).toBe('web');
  });
  it('odd spellings of the path never reach the core', async () => {
    const n = seen.filter((s) => s.who === 'core').length;
    const odd = ['/upload/import/short', '/upload/import/%2e%2e/x', '/upload/import/a//b', '/upload/import/./' + TOKEN, '/upload/import/' + TOKEN + '/', '/upload/import/' + TOKEN + '/x', '/UPLOAD/import/' + TOKEN, '/upload/Import/' + TOKEN,
      '/upload//import/' + TOKEN, '/upload/import/%2f' + TOKEN, '/upload/import/' + TOKEN + '%00', '/upload/import/' + TOKEN.replace('.', '%2e'), '/upload/import/' + 'a'.repeat(300), '/upload/import/' + TOKEN + ';x', '/upload/import/../mcp'];
    for (const e of [dev, prod]) for (const p of odd) expect(JSON.parse((await raw(e.port, p, { method: 'POST', body: 'x' })).body).who, p).not.toBe('core');
    expect(seen.filter((s) => s.who === 'core').length).toBe(n);
  });
  it('the token is never written to the access log or the error log; the folder part of the path still is', async () => {
    const t2 = '9d8c7b6a-1111-4222-8333-444455556666.' + 'Zz'.repeat(21) + 'Q';
    for (const e of [dev, prod]) {
      await raw(e.port, `/upload/import/${t2}`, { method: 'POST', body: 'x' });
      await raw(e.port, `/upload/import/${t2}?x=1&token=${t2}`, { method: 'POST', body: 'x' });
      await post(e.port, `/upload/import/${t2}`, 200 * MiB + 1).catch(() => {}); // an error the edge itself logs
      await raw(e.port, '/mcp?code=SECRETCODE', { method: 'POST', body: 'x' });
      await new Promise((r) => setTimeout(r, 400));
      const all = readLog(e) + readErrLog(e);
      expect(all).not.toContain(t2); expect(all).not.toContain(t2.split('.')[1]); expect(all).not.toContain(t2.split('.')[0]);
      expect(all).not.toContain('SECRETCODE');
      expect(all).toContain('/upload/import/'); // it is logged, cut after the folder name
      expect(all).toContain('"uri":"/upload/import/"');
    }
  });
  it('an upload-shaped path with any %xx in it keeps the 1 MB cap (the cap is judged on the raw target, not the decoded path)', async () => {
    const n = seen.length;
    const paths = [`/upload/import/${TOKEN.replace('.', '%2e')}`, '/upload/import/%2e' + 'A'.repeat(40), '/upload/import/' + 'A'.repeat(30) + '%2E%2E', '/upload/import/' + 'A'.repeat(30) + '%41' + 'A'.repeat(10),
      '/upload/%69mport/' + TOKEN, '/upload/import%2f' + TOKEN, '//upload/import/' + TOKEN, '/./upload/import/' + TOKEN, '/Upload/import/' + TOKEN];
    for (const e of [dev, prod]) for (const p of paths) {
      const r = await post(e.port, p, 8 * MiB).catch(() => ({ status: 0, body: '' }));
      expect([413, 0], p).toContain(r.status);
      if (p === paths[0]) expect(r.status, p).toBe(413);
    }
    expect(seen.length).toBe(n); // nothing of those bodies reached either upstream
  });
  it('encoded spellings of the other public paths keep their caps too (the same class of trick, checked on every matcher)', async () => {
    const n = seen.length;
    for (const e of [dev, prod]) {
      for (const p of ['/%6dcp', '/to%6ben', '/reg%69ster', '/auth/%70assword', '/auth/set-%70assword', '/oauth/c%6fnsent', '/%61pi/imports', '/te%61m']) {
        const r = await post(e.port, p, 2 * MiB).catch(() => ({ status: 0, body: '' }));
        expect([413, 0], p).toContain(r.status);
      }
    }
    expect(seen.length).toBe(n);
  });
  it('the token is cut from the logs in every spelling that reaches the edge', async () => {
    const t = '9d8c7b6a-1111-4222-8333-444455556666.' + 'Zz'.repeat(21) + 'Q';
    const ps = [`/upload/import/${t}`, `/upload/import/${t.replace('.', '%2e')}`, `/upload/import/x/${t}`, `/upload/import//${t}`, `//upload/import/${t}`, `/./upload/import/${t}`, `/upload/import/${t}?a=1`,
      `/Upload/import/${t}`, `/upload/%69mport/${t}`, `/upload/import%2f${t}`, `/upload/import/${t}/`];
    for (const e of [dev, prod]) for (const p of ps) { await raw(e.port, p, { method: 'POST', body: 'x' }).catch(() => {}); await raw(e.port, p).catch(() => {}); }
    await new Promise((r) => setTimeout(r, 500));
    for (const e of [dev, prod]) {
      const all = readLog(e) + readErrLog(e);
      // 8 chars of the token's tail: a bare 'Zz' also matches a random mkdtemp suffix in Caddy's own storage-path log line
      expect(all).not.toContain('ZzZzZzZz'); expect(all).not.toContain('9d8c7b6a-1111');
    }
  });
  it('POST /import/upload is the web form\'s path: to the web app with a 200 MB cap; every other spelling keeps 1 MB', async () => {
    for (const e of [dev, prod]) {
      const n = seen.length;
      const ok = await post(e.port, '/import/upload', 199 * MiB);
      expect(ok.status).toBe(200); expect(JSON.parse(ok.body)).toEqual({ who: 'web', bytes: 199 * MiB });
      expect(seen.length).toBe(n + 1); expect(seen[seen.length - 1].headers['nyx-edge-key']).toBeUndefined();
      const over = await post(e.port, '/import/upload', 200 * MiB + 1).catch(() => ({ status: 0, body: '' }));
      expect([413, 0]).toContain(over.status);
      expect(seen.length).toBe(n + 1);
      for (const p of ['/import/upload?x=1', '/import/upload/', '/%69mport/upload', '/Import/upload', '/import/Upload', '//import/upload', '/import/upload%2f']) {
        const r = await post(e.port, p, 2 * MiB).catch(() => ({ status: 0, body: '' }));
        expect([413, 0], p).toContain(r.status);
        if (p === '/import/upload?x=1') expect(r.status).toBe(413);
      }
      expect(seen.length).toBe(n + 1);
      const g = await raw(e.port, '/import/upload');
      expect(JSON.parse(g.body).who).toBe('web'); expect(seen[seen.length - 1].url).toBe('/import/upload');
      const put = await raw(e.port, '/import/upload', { method: 'PUT', body: 'x' });
      expect(JSON.parse(put.body).who).toBe('web');
      expect((await post(e.port, '/import/upload', 0).catch(() => ({ status: 0 }))).status).toBe(200);
    }
  });
});
