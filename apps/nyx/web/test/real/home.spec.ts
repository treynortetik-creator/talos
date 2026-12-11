// RULES, not fixtures: the real core is reseeded before the run with three people (ana, ben, cleo), and nothing here asserts any seeded text.
// What it asserts is what must be true for ANY data: who sees what, what is private, what the browser is told.
import AxeBuilder from '@axe-core/playwright';
import { type Browser, type BrowserContext, type Page, expect, test } from '@playwright/test';
import { cookieName, isListed } from './env.ts';

test.skip(!isListed('home'), 'NYX_REAL_ROUTES does not list home');

const PEOPLE = ['ana', 'ben', 'cleo'] as const;
const base = (): string => process.env.NYX_BASE_URL ?? '';

/** The dev sign-in, in the browser, as the contract says: GET /auth/dev?user=<handle>&return_to=/ . */
async function signInAs(browser: Browser, handle: string, opts: Parameters<Browser['newContext']>[0] = {}): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: base(), ...opts });
  const page = await context.newPage();
  await page.goto(`/auth/dev?user=${handle}&return_to=/`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mine'); // the home page: the "mine" title (or Welcome's own: both live under the one h1 of Mine)
  await page.waitForLoadState('networkidle');
  return { context, page };
}

/**
 * Everything of Mine that is the person's own and private: the lines of today's brief, open item texts, and the titles of recent pages that live in Mine.
 * (Suggestions and reviews are proposals on team or company pages: their titles are shared page titles that others may rightly see, so not here.)
 */
async function privateOf(page: Page): Promise<string[]> {
  const brief = await page.locator('.part li.brief-text').evaluateAll((lis) => lis.map((l) => l.childNodes[0]?.textContent ?? ''));
  const items = await page.locator('#items-h ~ ul .text').allInnerTexts();
  const recent = await page.locator('#rec-h ~ ul li').evaluateAll((lis) => lis.filter((l) => /^Mine,/.test(l.querySelector('p')?.textContent ?? '')).map((l) => l.querySelector('a, span')?.textContent ?? ''));
  return [...brief, ...items, ...recent].map((s) => s.trim()).filter((s) => s.length >= 4);
}

/** What one person's screen holds and what they were sent, to compare with what is another's. */
async function screenOf(browser: Browser, handle: string): Promise<{ mine: string[]; all: string }> {
  const bodies: string[] = [];
  const { context, page } = await signInAs(browser, handle, {});
  page.on('response', async (r) => bodies.push(await r.text().catch(() => '')));
  await page.reload();
  await page.waitForLoadState('networkidle');
  const mine = await privateOf(page);
  const all = `${await page.content()}\n${bodies.join('\n')}`;
  await context.close();
  return { mine, all };
}

test.describe('home', () => {
  for (const handle of PEOPLE)
    test(`${handle} sees their own name and the Mine title, and the reviews badge says what the panel lists`, async ({ browser }) => {
      const { context, page } = await signInAs(browser, handle);
      await expect(page).toHaveTitle(/^Mine · Nyx$/);
      // (a phone does not show the side list, but it is in the page: the name is in what the server sent)
      await expect(page.locator('nav.side .who')).toContainText(new RegExp(handle, 'i'));
      const badge = await page.locator('nav.side .count').first().textContent({ timeout: 1_000 }).catch(() => '0');
      const n = Number((badge ?? '0').replace(/\D/g, '') || '0');
      const panel = page.getByRole('region', { name: 'Reviews waiting on you' });
      if (await panel.count()) {
        const rows = await panel.locator('ul li').count();
        expect(rows, 'the panel lists the first 5 of what is waiting').toBe(Math.min(n, 5));
        if (n === 0) await expect(panel).toContainText('Nothing is waiting on you');
      }
      await context.close();
    });

  test('nothing of one person\'s Mine is on another\'s screen or in what they are sent, in both directions', async ({ browser }) => {
    const seen = { ana: await screenOf(browser, 'ana'), ben: await screenOf(browser, 'ben'), cleo: await screenOf(browser, 'cleo') };
    // A comparison with nothing to compare proves nothing: it fails (it does not skip) when the seed gives a person no Mine data.
    for (const handle of ['ana', 'ben'] as const) expect(seen[handle].mine.length, `${handle} has no Mine data in this seed (no brief lines, open items or Mine recent pages): this test has nothing to compare`).toBeGreaterThan(0);
    for (const from of PEOPLE)
      for (const to of PEOPLE) {
        if (from === to) continue;
        for (const t of seen[from].mine) expect(seen[to].all, `${to} must not see ${from}'s "${t}"`).not.toContain(t);
      }
  });

  test('cleo, who is in no team Atlas, sees no Atlas anywhere (and ana or ben does: there is something to see)', async ({ browser }) => {
    const ana = await screenOf(browser, 'ana');
    const ben = await screenOf(browser, 'ben');
    expect(ana.all.includes('Atlas') || ben.all.includes('Atlas'), 'neither ana nor ben sees "Atlas": the seed has no team Atlas for them, so cleo\'s empty screen proves nothing').toBe(true);
    expect((await screenOf(browser, 'cleo')).all).not.toContain('Atlas');
  });

  test('signed out: sent to /sign-in with where the person was; and a garbage cookie ends there too', async ({ browser }) => {
    const out = await browser.newContext({ baseURL: base() });
    const page = await out.newPage();
    await page.goto('/');
    await expect(page).toHaveURL(`${base()}/sign-in?return_to=%2F`);
    await out.close();
    const bad = await browser.newContext({ baseURL: base() });
    await bad.addCookies([{ name: cookieName(base()), value: 'garbage-cookie-value-0123456789', url: base(), httpOnly: true, secure: new URL(base()).protocol === 'https:' }]);
    const p2 = await bad.newPage();
    await p2.goto('/team');
    await expect(p2).toHaveURL(`${base()}/sign-in?return_to=%2Fteam`);
    await expect(p2.getByRole('heading', { level: 1 })).toHaveText('Sign in');
    await bad.close();
  });

  test('sign out, then Back: nothing of the person is shown', async ({ browser }) => {
    const { context, page } = await signInAs(browser, 'ana');
    const first = ((await page.locator('nav.side .who').first().textContent().catch(() => '')) ?? '').split(/\s{2,}|\n/)[0]?.trim() ?? '';
    await page.goto('/team');
    const answer = await page.evaluate(async () => (await fetch('/auth/sign-out', { method: 'POST' })).json());
    expect(answer).toMatchObject({ signed_out: true });
    await page.goBack();
    await expect(page).toHaveURL(`${base()}/sign-in?return_to=%2F`);
    if (first) expect(await page.content()).not.toContain(first);
    await context.close();
  });

  test('every page carries the policy: a content security policy, same-origin referrer, no sniffing, no framing, nothing cached', async ({ browser }) => {
    const { context, page } = await signInAs(browser, 'ana');
    for (const path of ['/', '/team', '/company', '/search', '/reviews', '/settings', '/sign-in', '/choose-password']) {
      const res = (await page.goto(path))!;
      const h = res.headers();
      expect(h['content-security-policy'], path).toContain("default-src 'self'");
      expect(h['content-security-policy'], path).toContain("frame-ancestors 'none'");
      expect(h['content-security-policy'], path).not.toContain("'unsafe-inline'");
      expect(h['referrer-policy'], path).toBe('same-origin');
      expect(h['x-content-type-options'], path).toBe('nosniff');
      expect(h['x-frame-options'], path).toBe('DENY');
      expect(h['cache-control'], path).toContain('no-store');
    }
    await context.close();
  });

  test('the session cookie\'s value is never in a page, a script or a data answer, and the browser talks only to this address', async ({ browser }) => {
    const { context, page } = await signInAs(browser, 'ana');
    const value = (await context.cookies()).find((c) => c.name === cookieName(base()))?.value ?? '';
    expect(value.length).toBeGreaterThan(8);
    const bodies: string[] = [];
    const origins = new Set<string>();
    page.on('request', (r) => origins.add(new URL(r.url()).origin));
    page.on('response', async (r) => bodies.push(`${JSON.stringify(r.headers()).replaceAll(/set-cookie/gi, '')}${await r.text().catch(() => '')}`));
    await page.reload();
    await page.goto('/team'); // a page of its own, and then a move inside the app, which asks the server for data
    await page.waitForLoadState('networkidle');
    await page.evaluate(() => { const a = document.createElement('a'); a.href = '/'; document.body.append(a); a.click(); });
    await page.waitForLoadState('networkidle');
    const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, document.cookie]));
    for (const s of [...bodies, await page.content(), stored]) expect(s).not.toContain(value);
    expect([...origins]).toEqual([base()]);
    await context.close();
  });

  test('a write with no Origin is refused, whoever sends it', async ({ playwright }) => {
    const api = await playwright.request.newContext({ baseURL: base() });
    const r = await api.post('/zone', { data: { time_zone: 'Europe/Paris' } });
    expect(r.status()).toBe(403);
    await api.dispose();
  });

  test('axe finds nothing on the home page', async ({ browser }) => {
    const { context, page } = await signInAs(browser, 'ana');
    const found = (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
    expect(found).toEqual([]);
    await context.close();
  });
});
