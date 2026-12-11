// The chain an AI client starts: /authorize with no session goes to sign-in and comes back to the consent page, which the CORE draws.
// Needs a local account (NYX_REAL_USER, NYX_REAL_PASSWORD) and a core that allows registering a client; skipped without them.
import { createHash, randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { isListed } from './env.ts';

test.skip(!isListed('consent'), 'NYX_REAL_ROUTES does not list consent');
test.skip(!process.env.NYX_REAL_USER || !process.env.NYX_REAL_PASSWORD, 'NYX_REAL_USER and NYX_REAL_PASSWORD are not set');

// No trace here: a trace holds the session cookie and the typed password, and these groups sign in with a real one.
test.use({ trace: 'off' });

test('a signed-out browser: /authorize, then sign-in with return_to the consent request; one wrong password, then the right one, then the consent page', async ({ browser, playwright }) => {
  const base = process.env.NYX_BASE_URL ?? '';
  const redirect = 'http://127.0.0.1:8765/callback';
  const api = await playwright.request.newContext({ baseURL: base });
  const reg = await api.post('/register', { data: { client_name: 'A test client', redirect_uris: [redirect], token_endpoint_auth_method: 'none', grant_types: ['authorization_code'], response_types: ['code'] } });
  expect(reg.status(), 'the client registers').toBeLessThan(300);
  const { client_id } = (await reg.json()) as { client_id: string };
  await api.dispose();
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const q = new URLSearchParams({ response_type: 'code', client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', scope: 'nyx', state: 'abc', resource: new URL('/mcp', base).href }); // RFC 8707: the core binds the token to /mcp and refuses an authorize without it (invalid_target)

  const context = await browser.newContext({ baseURL: base });
  const page = await context.newPage();
  await page.goto(`/authorize?${q}`);
  await expect(page).toHaveURL(/\/sign-in\?return_to=%2Foauth%2Fconsent%3Freq%3D[A-Za-z0-9_-]{20,64}$/);
  await page.getByLabel('Username').fill(process.env.NYX_REAL_USER!);
  await page.getByLabel('Password', { exact: true }).fill('a-wrong-password-value');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText("That username and password don't match.");
  await expect(page.locator('input[name=return_to]')).toHaveValue(/^\/oauth\/consent\?req=/);
  await page.getByLabel('Username').fill(process.env.NYX_REAL_USER!);
  await page.getByLabel('Password', { exact: true }).fill(process.env.NYX_REAL_PASSWORD!);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/oauth\/consent\?req=/);
  await expect(page.locator('body')).toContainText('Only approve if you started connecting Claude yourself just now.'); // the core's page; it is never approved here
  await context.close();
});
