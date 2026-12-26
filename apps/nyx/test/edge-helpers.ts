import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EDGE_HASHED_FILES, routesHash } from '../src/edge.ts';

export const CADDY = process.env.NYX_CADDY ?? 'caddy';
export const EDGE_DIR = new URL('../edge/', import.meta.url).pathname;

export const freePort = (): Promise<number> => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });

export interface Seen { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }
export interface Echo { port: number; seen: Seen[]; last(): Seen; close(): Promise<void>; onRequest?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean | void }
/** A stand-in upstream that records every request and says who answered. */
export async function startEcho(name: string): Promise<Echo> {
  const e = { seen: [] as Seen[] } as Echo;
  const srv = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => { if (body.length < 100000) body += c; });
    req.on('end', () => {
      e.seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      if (e.onRequest?.(req, res)) return;
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'core_cookie=1; Path=/' });
      res.end(JSON.stringify({ who: name, url: req.url }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  e.port = (srv.address() as net.AddressInfo).port;
  e.last = () => e.seen[e.seen.length - 1];
  e.close = () => new Promise((r) => { srv.closeAllConnections(); srv.close(() => r()); });
  return e;
}

export interface Edge { port: number; log: string; stop(): Promise<void> }
export async function startCaddy(file: 'Caddyfile.dev' | 'Caddyfile', env: Record<string, string>): Promise<Edge> {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), 'nyx-edge-'));
  const log = join(dir, 'access.log');
  // What edge/Dockerfile writes into the image: the hash of the production config this Caddy loads.
  const hashFile = join(dir, 'routes.sha256');
  writeFileSync(hashFile, routesHash(EDGE_HASHED_FILES.map((f) => readFileSync(join(EDGE_DIR, f)))));
  const full = { ...process.env, NYX_EDGE_LOG: `file "${log}"`, NYX_EDGE_ERR_LOG: `file "${log}.err"`, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir, NYX_EDGE_ROUTES_HASH_FILE: hashFile, ...(file === 'Caddyfile' ? { PORT: String(port) } : { NYX_EDGE_PORT: String(port) }), ...env } as Record<string, string>;
  const child: ChildProcess = spawn(CADDY, ['run', '--config', join(EDGE_DIR, file), '--adapter', 'caddyfile'], { env: full, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = ''; child.stderr!.on('data', (c) => (err += c));
  for (let i = 0; i < 100; i++) {
    if (await new Promise<boolean>((r) => { const s = net.connect(port, '127.0.0.1'); s.on('connect', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); })) break;
    if (child.exitCode !== null) throw new Error('caddy exited: ' + err.slice(-800));
    await new Promise((r) => setTimeout(r, 100));
  }
  return { port, log, stop: () => new Promise((r) => { child.on('exit', () => r()); child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 3000); }) };
}
export const readLog = (e: Edge) => (existsSync(e.log) ? readFileSync(e.log, 'utf8') : '');
export const readErrLog = (e: Edge) => (existsSync(e.log + '.err') ? readFileSync(e.log + '.err', 'utf8') : '');

/** A raw request, so odd paths and headers reach Caddy exactly as written. */
export function raw(port: number, path: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((res, rej) => {
    const r = http.request({ host: '127.0.0.1', port, path, method: o.method ?? 'GET', headers: o.headers, setHost: true }, (x) => { let b = ''; x.on('data', (c) => (b += c)); x.on('end', () => res({ status: x.statusCode!, headers: x.headers, body: b })); });
    r.on('error', rej); if (o.body) r.write(o.body); r.end();
  });
}
