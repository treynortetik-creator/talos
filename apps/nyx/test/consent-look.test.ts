// The OAuth consent page's look: the Nyx tokens in one inline style that the CSP allows by its hash (never 'unsafe-inline'), the return line,
// and every safety text kept. Screenshots in light and dark go to NYX_CONSENT_SHOTS when it is set.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser as PwBrowser } from 'playwright-core';
import { createTestDb, seedWorld, type TestDb } from './helpers.ts';
import { Browser, authorizeUrl, pkce, register, startAuth, type Auth, type Res } from './oauth-helpers.ts';
import { CLAUDE_CALLBACK, redirectAllowed } from '../src/oauth.ts';
import { returnHost } from '../src/consent.ts';

let db: TestDb; let a: Auth; let pw: PwBrowser;
beforeAll(async () => { db = await createTestDb(); await seedWorld(db); a = await startAuth(db); pw = await chromium.launch(); });
afterAll(async () => { await pw?.close(); await a.close(); await db.drop(); });

/** The consent page for cleo, for a client registered with this redirect. */
async function consentPage(redirect: string, name = 'Claude Code (mine)'): Promise<{ res: Res; path: string }> {
  const id = await register(a, redirect, name);
  const b = new Browser(a.base); await b.get('/auth/dev?user=cleo');
  const au = await b.get(authorizeUrl(id, pkce().challenge, { redirect }));
  expect(au.location).toMatch(/^\/oauth\/consent\?req=/);
  return { res: await b.get(au.location!), path: au.location! };
}
const styles = (html: string) => [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]);
const sha = (s: string) => `'sha256-${createHash('sha256').update(s).digest('base64')}'`;

describe('the consent page look', () => {
  it('one inline style, allowed by its sha256 in the CSP; no unsafe-inline, no other style or script source', async () => {
    const { res } = await consentPage('http://127.0.0.1:5555/callback');
    expect(res.status).toBe(200);
    const csp = res.headers.get('content-security-policy')!;
    const css = styles(res.text);
    expect(css).toHaveLength(1);
    expect(csp).toBe(`default-src 'none'; style-src ${sha(css[0])}; frame-ancestors 'none'; base-uri 'none'`);
    expect(csp).not.toMatch(/unsafe/);
    expect(res.text).not.toMatch(/<script|\sstyle=|<link/i); // nothing the CSP would have to allow besides that one style
    // the web's tokens, both looks
    expect(css[0]).toContain('--bg:#0b1416'); expect(css[0]).toContain('--accent:#00adb4');
    expect(css[0]).toMatch(/@media \(prefers-color-scheme:light\)\{:root\{[^}]*--bg:#f3f6f6[^}]*--accent:#007a80/);
  });
  it('the error page uses the same style under the same CSP', async () => {
    const b = new Browser(a.base); await b.get('/auth/dev?user=cleo');
    const r = await b.get('/oauth/consent?req=' + 'A'.repeat(43));
    expect(r.status).toBe(400);
    expect(r.headers.get('content-security-policy')).toBe(`default-src 'none'; style-src ${sha(styles(r.text)[0])}; frame-ancestors 'none'; base-uri 'none'`);
  });
  it('a loopback redirect reads "localhost (this computer)", one line, no port, for each loopback spelling', async () => {
    for (const redirect of ['http://127.0.0.1:5555/callback', 'http://localhost:41234/callback', 'http://[::1]:60000/callback']) {
      const { res } = await consentPage(redirect);
      expect(res.text, redirect).toContain('<p>After you approve, you go back to:</p><p class="host">localhost (this computer)</p>');
      expect(res.text, redirect).not.toMatch(/5555|41234|60000|127\.0\.0\.1|\[::1\]/);
      expect(res.text).not.toContain('That is this computer.');
    }
  });
  it('a non-loopback redirect still shows its host as it is', async () => {
    const { res } = await consentPage(CLAUDE_CALLBACK);
    expect(res.text).toContain('<p class="host">claude.ai</p>');
    expect(res.text).not.toContain('this computer');
    expect(returnHost('https://example.com:8443/cb')).toBe('example.com:8443'); // a port on a non-loopback host is kept
    expect(returnHost('http://localhost/cb')).toBe('localhost (this computer)');
  });
  it('only a loopback http redirect, written as redirectAllowed takes it, is "this computer": never another scheme or a rewritten spelling', () => {
    for (const uri of ['myapp://localhost/cb', 'https://localhost/cb', 'http://127.1/cb', 'http://0x7f000001/cb', 'http://LOCALHOST/cb', 'https://127.0.0.1:5555/cb']) {
      expect(redirectAllowed(uri), uri).toBe(false); // registration already refuses them; the page must not lean on that
      expect(returnHost(uri), uri).not.toContain('this computer');
    }
    for (const uri of ['http://localhost/cb', 'http://127.0.0.1:1/cb', 'http://[::1]:60000/callback']) expect(returnHost(uri), uri).toBe('localhost (this computer)');
  });
  it('every safety text and button is still there', async () => {
    const { res } = await consentPage('http://127.0.0.1:5555/callback', 'Some App');
    for (const t of ['Signed in as <strong>Cleo</strong>', 'App name: <strong>Some App</strong>', '(the app chose this name itself)', 'It will be able to: <strong>Read and write your pages</strong>',
      'Only approve if you started connecting Claude yourself just now.', '<button class="go" type="submit" name="decision" value="approve">Approve</button>', '<button type="submit" name="decision" value="deny">Deny</button>',
      '<form method="post" action="/oauth/consent"']) expect(res.text, t).toContain(t);
  });
  it('in Chromium, under the real headers: the style is applied (no CSP refusal), in light and in dark; screenshots of both', async () => {
    const { res, path } = await consentPage('http://127.0.0.1:5555/callback');
    const shots = process.env.NYX_CONSENT_SHOTS;
    if (shots) mkdirSync(shots, { recursive: true });
    const headers: Record<string, string> = {}; res.headers.forEach((v, k) => { if (k !== 'set-cookie') headers[k] = v; });
    for (const [scheme, bg, button] of [['dark', 'rgb(11, 20, 22)', 'rgb(0, 173, 180)'], ['light', 'rgb(243, 246, 246)', 'rgb(0, 122, 128)']] as const) {
      const ctx = await pw.newContext({ colorScheme: scheme, viewport: { width: 900, height: 820 } });
      const page = await ctx.newPage();
      const refused: string[] = [];
      page.on('console', (m) => { if (/Content Security Policy|Refused/i.test(m.text())) refused.push(m.text()); });
      // the page exactly as the core served it, headers and all, at its own address
      await page.route('**/*', (route) => route.fulfill({ status: res.status, headers, body: res.text }));
      await page.goto(`${a.base}${path}`);
      expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(bg);
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('button.go')!).backgroundColor)).toBe(button);
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('.host')!).whiteSpace + '|' + document.querySelector('.host')!.getClientRects().length)).toBe('normal|1');
      expect(refused).toEqual([]);
      if (shots) await page.screenshot({ path: join(shots, `consent-${scheme}.png`), fullPage: true });
      await ctx.close();
    }
    if (shots) expect(readFileSync(join(shots, 'consent-dark.png')).length).toBeGreaterThan(1000);
  });
});
