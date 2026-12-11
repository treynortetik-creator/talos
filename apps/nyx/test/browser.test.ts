import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { chromium, type Browser as PwBrowser, type BrowserContext } from 'playwright-core';
import { createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { startAuth, pkce, tokenPost, mcpCall, setPassword, type Auth } from './oauth-helpers.ts';
import { startCaddy, freePort, type Edge } from './edge-helpers.ts';
import { startStubWeb } from '../edge/dev/stub-web.ts';
import { createNyxServer } from '../src/server.ts';
import { DevTokenAuth } from '../src/auth.ts';
import { runAdmin } from '../src/admin.ts';

/** Real Chromium, through the real Caddyfile.dev, to the real core: every form post of the sign-in chain must be ACCEPTED. */
let db: TestDb; let w: World; let pw: PwBrowser;
beforeAll(async () => { db = await createTestDb(); w = await seedWorld(db); pw = await chromium.launch(); });
afterAll(async () => { await pw?.close(); await db.drop(); });

interface Stack { port: number; origin: string; edge: Edge; web: http.Server; core: http.Server; ctx: BrowserContext; captured: URL[]; cbServer: http.Server; cbPort: number }
async function stack(referrerPolicy?: string): Promise<Stack> {
  const port = await freePort(); const webPort = await freePort(); const corePort = await freePort(); const cbPort = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const dev = new DevTokenAuth(Buffer.from('test-only-key-test-only-key-test-only'));
  const core = createNyxServer({ pool: db.app, verifier: dev, dev: { auth: dev, enabled: true }, publicUrl: origin, nodeEnv: 'test', edgeKey: 'k' });
  await new Promise<void>((r) => core.listen(corePort, '127.0.0.1', r));
  const web = await startStubWeb(webPort, { referrerPolicy });
  // the edge listens on the port the core believes is public
  const edge = await (async () => { const e = await startCaddy('Caddyfile.dev', { NYX_CORE_ADDR: `127.0.0.1:${corePort}`, NYX_WEB_ADDR: `127.0.0.1:${webPort}`, NYX_PUBLIC_HOST: `127.0.0.1:${port}`, NYX_EDGE_KEY: 'k' }); return e; })();
  const captured: URL[] = [];
  const cbServer = http.createServer((req, res) => { captured.push(new URL(req.url!, 'http://x')); res.end('callback'); });
  await new Promise<void>((r) => cbServer.listen(cbPort, '127.0.0.1', r));
  const ctx = await pw.newContext();
  return { port: edge.port, origin: `http://127.0.0.1:${edge.port}`, edge, web, core, ctx, captured, cbServer, cbPort };
}
const down = async (s: Stack) => { await s.ctx.close(); await s.edge.stop(); await new Promise((r) => s.web.close(r)); await new Promise((r) => s.core.close(r)); await new Promise((r) => s.cbServer.close(r)); };
// The edge picks its own free port, but the core's public URL must equal what the browser sees, so start the edge first.
async function matched(referrerPolicy?: string): Promise<Stack & { publicUrl: string }> {
  for (let i = 0; i < 5; i++) {
    const edgePort = await freePort(); const webPort = await freePort(); const corePort = await freePort(); const cbPort = await freePort();
    const publicUrl = `http://127.0.0.1:${edgePort}`;
    const dev = new DevTokenAuth(Buffer.from('test-only-key-test-only-key-test-only'));
    const core = createNyxServer({ pool: db.app, verifier: dev, dev: { auth: dev, enabled: true }, publicUrl, nodeEnv: 'test', edgeKey: 'k' });
    await new Promise<void>((r) => core.listen(corePort, '127.0.0.1', r));
    const web = await startStubWeb(webPort, { referrerPolicy });
    const env = { NYX_CORE_ADDR: `127.0.0.1:${corePort}`, NYX_WEB_ADDR: `127.0.0.1:${webPort}`, NYX_PUBLIC_HOST: `127.0.0.1:${edgePort}`, NYX_EDGE_KEY: 'k', NYX_EDGE_PORT_FIXED: String(edgePort) };
    const edge = await startCaddyOn(edgePort, env).catch(() => null);
    if (!edge) { await new Promise((r) => core.close(r)); await new Promise((r) => web.close(r)); continue; }
    const captured: URL[] = [];
    const cbServer = http.createServer((req, res) => { captured.push(new URL(req.url!, 'http://x')); res.end('callback'); });
    await new Promise<void>((r) => cbServer.listen(cbPort, '127.0.0.1', r));
    return { port: edgePort, origin: publicUrl, publicUrl, edge, web, core, ctx: await pw.newContext(), captured, cbServer, cbPort };
  }
  throw new Error('no free port');
}
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CADDY, EDGE_DIR } from './edge-helpers.ts';
import net from 'node:net';
async function startCaddyOn(port: number, env: Record<string, string>): Promise<Edge> {
  const dir = mkdtempSync(join(tmpdir(), 'nyx-edge-')); const log = join(dir, 'access.log');
  const child = spawn(CADDY, ['run', '--config', join(EDGE_DIR, 'Caddyfile.dev'), '--adapter', 'caddyfile'], { env: { ...process.env, NYX_EDGE_LOG: `file ${log}`, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir, NYX_EDGE_PORT: String(port), ...env }, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    if (await new Promise<boolean>((r) => { const s = net.connect(port, '127.0.0.1'); s.on('connect', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); })) return { port, log, stop: () => new Promise((r) => { child.on('exit', () => r()); child.kill('SIGTERM'); }) };
    if (child.exitCode !== null) throw new Error('caddy exited');
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('caddy did not start');
}

describe('forms posted by a real browser are accepted', () => {
  it('password sign-in: wrong, then right, lands on the return_to page with a session', async () => {
    const s = await matched();
    try {
      await setPassword({ base: s.origin }, db, 'cleo', 'a browser friendly passphrase', s.origin);
      const page = await s.ctx.newPage();
      await page.goto(`${s.origin}/sign-in?return_to=${encodeURIComponent('/team')}`);
      await page.fill('#username', 'cleo'); await page.fill('#password', 'wrong wrong wrong wrong'); await page.click('#go');
      await page.waitForURL(/\/sign-in\?e=no_match/);
      expect(page.url()).toContain('return_to=%2Fteam');
      await page.fill('#username', 'cleo'); await page.fill('#password', 'a browser friendly passphrase'); await page.click('#go');
      await page.waitForURL(`${s.origin}/team`);
      expect((await s.ctx.cookies()).some((c) => c.name === 'nyx_dev' && c.httpOnly)).toBe(true);
    } finally { await down(s); }
  });
  it('set-password from a link in the address bar (secret in the fragment) is accepted', async () => {
    const s = await matched();
    try {
      const link = await runAdmin(db.admin, ['set-password-link', 'ben'], { publicUrl: s.origin });
      expect(link).toContain('/choose-password#s=');
      const page = await s.ctx.newPage();
      await page.goto(link);
      await page.fill('#password', 'ben chooses a long passphrase');
      await page.click('#go');
      await page.waitForURL(`${s.origin}/`);
      expect((await s.ctx.cookies()).some((c) => c.name === 'nyx_dev')).toBe(true);
      expect(s.edge.log).toBeTruthy();
    } finally { await down(s); }
  });
  it('the whole chain in the browser: /authorize -> /sign-in -> password -> consent -> Approve -> code at the loopback redirect -> token -> nyx_search', async () => {
    const s = await matched();
    try {
      await setPassword({ base: s.origin }, db, 'cleo', 'a browser friendly passphrase', s.origin);
      const redirect = `http://127.0.0.1:${s.cbPort}/callback`;
      const resource = `${s.origin}/mcp`;
      const reg = await (await fetch(`${s.origin}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'none', client_name: 'Browser Test' }) })).json();
      const { verifier, challenge } = pkce();
      const page = await s.ctx.newPage();
      await page.goto(`${s.origin}/authorize?${new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', resource, state: 'abc' })}`);
      await page.waitForURL(/\/sign-in\?return_to=/);
      await page.fill('#username', 'cleo'); await page.fill('#password', 'a browser friendly passphrase'); await page.click('#go');
      await page.waitForURL(/\/oauth\/consent\?req=/);
      expect(await page.textContent('body')).toContain('Only approve if you started connecting Claude yourself just now.');
      await page.click('button[value=approve]');
      await page.waitForURL(/127\.0\.0\.1:\d+\/callback\?/, { timeout: 8000 });
      const cb = s.captured[s.captured.length - 1];
      expect(cb.searchParams.get('state')).toBe('abc');
      const tok = await (await fetch(`${s.origin}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code: cb.searchParams.get('code')!, code_verifier: verifier, client_id: reg.client_id, redirect_uri: redirect, resource }) })).json();
      const r = await fetch(`${s.origin}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tok.access_token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nyx_search', arguments: {} } }) });
      expect(r.status).toBe(200);
    } finally { await down(s); }
  });
  it('control: a page served with Referrer-Policy no-referrer makes the browser send Origin: null, and the core refuses it (so the checks above can really fail)', async () => {
    const s = await matched('no-referrer');
    try {
      await setPassword({ base: s.origin }, db, 'cleo', 'a browser friendly passphrase', s.origin);
      const page = await s.ctx.newPage();
      await page.goto(`${s.origin}/sign-in`);
      await page.fill('#username', 'cleo'); await page.fill('#password', 'a browser friendly passphrase');
      const [resp] = await Promise.all([page.waitForResponse((r) => r.url().endsWith('/auth/password')), page.click('#go')]);
      expect(resp.status()).toBe(403);
    } finally { await down(s); }
  });
});
