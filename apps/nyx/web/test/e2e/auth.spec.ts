import AxeBuilder from '@axe-core/playwright';
import { type Locator, type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { BUSY_SECRET, GOOD_SECRET, GOOD_SESSION, RIGHT_PASSWORD } from '../mock/constants.ts';
import { checks, coreLog, expect, noSideways, posts, setState, test, violations, writes, tapTo } from './helpers.ts';

const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const WIDTHS = [320, 390, 699, 700, 1280];
const DEAD = "This link doesn't work. It may have been cut short when it was copied, already used, or be more than 3 days old. Ask for a new one.";
const LINK = `/choose-password#s=${GOOD_SECRET}&u=ana`;
const KEY = 'nyx-choose-password';

test.beforeEach(async ({ context }) => {
  await setState();
  await context.clearCookies(); // these are people who are not signed in
});

const alertOf = (page: Page) => page.getByRole('alert');

test.describe('/sign-in', () => {
  test('the form, in the words: title, Google, username, password, button, and the line under it; no shell; the core is never asked', async ({ page }) => {
    const res = (await page.goto('/sign-in'))!;
    expect(res.status()).toBe(200);
    await expect(page).toHaveTitle('Sign in · Nyx');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sign in');
    await expect(page.getByRole('link', { name: 'Sign in with Google' })).toHaveAttribute('href', '/auth/google');
    await expect(page.getByLabel('Username')).toBeVisible();
    await expect(page.getByLabel('Password', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
    await expect(page.getByRole('main')).toContainText('Forgot it? Ask the person who invited you for a new link.');
    // the admin-link hint is after the Google button and before the form; the Google button stays first
    const hint = page.getByText('Got a link from your admin? Use your username below.');
    await expect(hint).toBeVisible();
    const top = (l: Locator) => l.evaluate((e) => e.getBoundingClientRect().top);
    expect(await top(page.getByRole('link', { name: 'Sign in with Google' }))).toBeLessThan(await top(hint));
    expect(await top(hint)).toBeLessThan(await top(page.getByLabel('Username')));
    await expect(page.getByRole('navigation')).toHaveCount(0);
    await expect(alertOf(page)).toHaveCount(0);
    expect(await coreLog(), 'sign-in never asks the core').toEqual([]);
    expect(res.headers()['cache-control']).toBe('private, no-store');
    expect(res.headers()['referrer-policy']).toBe('same-origin');
    expect(res.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
  });

  test('a plain form post, form-encoded, to the edge; the right attributes for a password manager; paste works', async ({ page }) => {
    await page.goto('/sign-in');
    const form = page.locator('form');
    await expect(form).toHaveAttribute('method', 'post');
    await expect(form).toHaveAttribute('action', '/auth/password');
    await expect(form).not.toHaveAttribute('enctype', /.+/); // the default is form-encoded
    const u = page.getByLabel('Username');
    await expect(u).toHaveAttribute('name', 'username');
    await expect(u).toHaveAttribute('autocomplete', 'username');
    await expect(u).toHaveAttribute('autocapitalize', 'none');
    await expect(u).toHaveAttribute('spellcheck', 'false');
    const p = page.getByLabel('Password', { exact: true });
    await expect(p).toHaveAttribute('name', 'password');
    await expect(p).toHaveAttribute('autocomplete', 'current-password');
    await expect(p).toHaveAttribute('type', 'password');
    for (const f of [u, p]) expect(await f.evaluate((e) => getComputedStyle(e).fontSize), '16 px fields: a phone does not zoom').toBe('16px');
    expect(await page.evaluate(() => document.querySelector('input[name=password]')!.hasAttribute('onpaste'))).toBe(false);
  });

  test('Show and Hide: the password is text while shown; the button says which', async ({ page }) => {
    await page.goto('/sign-in');
    const p = page.getByLabel('Password', { exact: true });
    await p.fill('abc');
    await page.getByRole('button', { name: 'Show' }).click();
    await expect(p).toHaveAttribute('type', 'text');
    await page.getByRole('button', { name: 'Hide' }).click();
    await expect(p).toHaveAttribute('type', 'password');
  });

  for (const [code, words] of [
    ['no_match', "That username and password don't match."],
    ['too_many', 'Too many tries. Wait a minute, then try again.'],
    ['too_long', 'Use at most 256 characters.'],
    ['not_allowed', "Google sign-in didn't work for Nyx. Try again, or ask the person who invited you."],
  ] as const)
    test(`?e=${code} is a line at the top of the form, described by the fields, and focused`, async ({ page }) => {
      await page.goto(`/sign-in?e=${code}`);
      await expect(alertOf(page)).toHaveText(words);
      await expect(alertOf(page)).toBeFocused();
      const id = await alertOf(page).getAttribute('id');
      await expect(page.getByLabel('Username')).toHaveAttribute('aria-describedby', id!);
      await expect(page.getByLabel('Password', { exact: true })).toHaveAttribute('aria-describedby', id!);
      // at the top of the form: before the first field
      expect(await page.evaluate(() => document.querySelector('form')!.firstElementChild!.getAttribute('role'))).toBe('alert');
    });

  test('any other ?e= is ignored, including the names every object has', async ({ page }) => {
    for (const e of ['bogus', 'link_dead', 'too_short', '__proto__', 'constructor', 'toString', '', 'NO_MATCH']) {
      await page.goto(`/sign-in?e=${e}`);
      await expect(alertOf(page), e).toHaveCount(0);
    }
  });

  test('return_to is copied into the form and the Google link only when the allowlist has it', async ({ page }) => {
    await page.goto('/sign-in?return_to=%2Fteam');
    await expect(page.locator('input[name=return_to]')).toHaveValue('/team');
    await expect(page.getByRole('link', { name: 'Sign in with Google' })).toHaveAttribute('href', '/auth/google?return_to=%2Fteam');
    await expect(page.getByRole('link', { name: 'Sign in with Google' })).toHaveAttribute('data-sveltekit-reload', '');
    for (const bad of ['//evil.test', 'https://evil.test/', '/page/x', '/search?q=1', '%2F%2Fevil.test', '/team%2f..']) {
      await page.goto(`/sign-in?return_to=${encodeURIComponent(bad)}`);
      await expect(page.locator('input[name=return_to]'), bad).toHaveCount(0);
      await expect(page.getByRole('link', { name: 'Sign in with Google' }), bad).toHaveAttribute('href', '/auth/google');
    }
  });

  test('a wrong password: the words, return_to kept, and nothing typed is kept; then the right one lands where the person was going', async ({ page }) => {
    await page.goto('/sign-in?return_to=%2Fteam');
    await page.getByLabel('Username').fill('ana');
    await page.getByLabel('Password', { exact: true }).fill('not-the-password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page).toHaveURL(`${PUBLIC}/sign-in?e=no_match&return_to=%2Fteam`);
    await expect(alertOf(page)).toHaveText("That username and password don't match.");
    await expect(page.locator('input[name=return_to]')).toHaveValue('/team');
    await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
    expect(page.url()).not.toContain('not-the-password');
    await page.getByLabel('Username').fill('ana');
    await page.getByLabel('Password', { exact: true }).fill(RIGHT_PASSWORD);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page).toHaveURL(`${PUBLIC}/team`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('My team');
  });

  test('the other answers of the core are drawn: too many tries, too long', async ({ page }) => {
    await page.goto('/sign-in');
    await page.getByLabel('Username').fill('busy');
    await page.getByLabel('Password', { exact: true }).fill('x');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(alertOf(page)).toHaveText('Too many tries. Wait a minute, then try again.');
    await page.getByLabel('Username').fill('ana');
    await page.getByLabel('Password', { exact: true }).fill('a'.repeat(257));
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(alertOf(page)).toHaveText('Use at most 256 characters.');
  });

  test('Google: the core\'s refusal comes back as the not_allowed line', async ({ page }) => {
    await page.goto('/sign-in');
    await page.getByRole('link', { name: 'Sign in with Google' }).click();
    await expect(page).toHaveURL(`${PUBLIC}/sign-in?e=not_allowed`);
    await expect(alertOf(page)).toContainText("Google sign-in didn't work for Nyx");
  });

  test('the Origin the core receives on the form post is exactly the public origin (this is what the referrer policy is for)', async ({ page }) => {
    await page.goto('/sign-in');
    await page.getByLabel('Username').fill('ana');
    await page.getByLabel('Password', { exact: true }).fill('nope');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(alertOf(page)).toBeVisible();
    expect(await posts()).toEqual([{ path: '/auth/password', origin: PUBLIC, fields: ['username', 'password'] }]);
    expect(await violations()).toEqual([]);
  });

  test('with JavaScript off the form signs in, and Show and Hide are simply absent', async ({ browser }) => {
    const ctx = await browser.newContext({ baseURL: PUBLIC, javaScriptEnabled: false });
    const page = await ctx.newPage();
    await page.goto('/sign-in?return_to=%2Fsearch');
    await expect(page.getByRole('button', { name: /Show|Hide/ })).toHaveCount(0);
    await page.getByLabel('Username').fill('ana');
    await page.getByLabel('Password', { exact: true }).fill(RIGHT_PASSWORD);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page).toHaveURL(`${PUBLIC}/search`);
    expect((await posts())[0]?.origin).toBe(PUBLIC);
    await ctx.close();
  });

  test('Back after a post never fills a password, and the page is not cached', async ({ page }) => {
    await page.goto('/sign-in');
    await page.getByLabel('Username').fill('ana');
    await page.getByLabel('Password', { exact: true }).fill('not-the-password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(alertOf(page)).toBeVisible();
    await page.goBack();
    await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
  });

  test('axe clean, no sideways scroll from 320 to 1280, with and without an error', async ({ page }) => {
    for (const path of ['/sign-in', '/sign-in?e=no_match&return_to=%2Fteam']) {
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      expect(await axe(page), path).toEqual([]);
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 800 });
        expect(await noSideways(page), `${path} at ${width}`).toBeLessThanOrEqual(0);
      }
    }
  });

  test('every control is at least 44 tall', async ({ page }) => {
    await page.goto('/sign-in');
    for (const el of await page.locator('a[href], button, input:not([type=hidden])').all()) expect((await el.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
  });

  test('it never asks the core and is no loop: signed in or not, it is the same page', async ({ page, context }) => {
    await context.addCookies([{ name: 'nyx_dev', value: GOOD_SESSION, url: PUBLIC }]);
    await page.goto('/sign-in');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sign in');
    expect(await coreLog()).toEqual([]);
  });
});

/** Every request the page made, with where its bytes went. */
const watch = (page: Page) => {
  const seen: { url: string; method: string; body: string | null; headers: string }[] = [];
  page.on('request', (r) => seen.push({ url: r.url(), method: r.method(), body: r.postData(), headers: JSON.stringify(r.headers()) }));
  return seen;
};

test.describe('/choose-password', () => {
  test('the link: the fragment leaves the address bar and the history before anything else; the secret is in no request but the post', async ({ page }) => {
    const seen = watch(page);
    const logs: string[] = [];
    page.on('console', (m) => logs.push(m.text()));
    const res = (await page.goto(LINK))!;
    expect(res.status()).toBe(200);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Choose a password');
    await expect(page).toHaveTitle('Choose a password · Nyx');
    expect(page.url()).toBe(`${PUBLIC}/choose-password`);
    // the history has no entry with it either
    await page.goto('about:blank');
    await page.goBack();
    expect(page.url()).toBe(`${PUBLIC}/choose-password`);
    await expect(page.getByLabel('Username')).toHaveValue('ana'); // read again from what this tab kept
    await page.waitForLoadState('networkidle');
    // the one request that carries it is the check of the link: a POST to /auth/check-link, in the body alone (never the address or a header)
    for (const r of seen) {
      if (r.url === `${PUBLIC}/auth/check-link`) {
        expect(r.method).toBe('POST');
        expect(r.body).toBe(`secret=${GOOD_SECRET}`);
        expect(r.headers).not.toContain(GOOD_SECRET);
      } else expect(`${r.url}\n${r.headers}\n${r.body}`, r.url).not.toContain(GOOD_SECRET);
    }
    // once on the load, once more on the load from the history; each one a POST of the secret alone, with the page's own Origin
    const asked = await checks();
    expect(asked.length).toBeGreaterThanOrEqual(1);
    for (const c of asked) expect(c).toEqual({ path: '/auth/check-link', origin: PUBLIC, fields: ['secret'] });
    expect(logs.join('\n')).not.toContain(GOOD_SECRET);
    expect(await page.title()).not.toContain(GOOD_SECRET);
    expect(await page.content()).not.toContain(GOOD_SECRET);
    expect(await posts()).toEqual([]);
    expect(await coreLog(), 'never asks the core').toEqual([]);
  });

  test('while the link is being checked the card says so, and the line goes once the answer is in', async ({ page }) => {
    let release: () => void = () => {};
    const held = new Promise<void>((ok) => (release = ok));
    await page.route('**/auth/check-link', async (route) => {
      await held;
      await route.continue();
    });
    await page.goto(LINK);
    await expect(page.getByRole('status').filter({ hasText: 'Checking your link…' })).toBeVisible();
    await expect(page.getByLabel('Username')).toHaveCount(0);
    release();
    await expect(page.getByLabel('Username')).toHaveValue('ana');
    await expect(page.getByText('Checking your link…')).toHaveCount(0);
  });

  test('the form: the username is shown and read only, and is not posted; two fields for the password; the attributes for a password manager', async ({ page }) => {
    await page.goto(LINK);
    const u = page.getByLabel('Username');
    await expect(u).toHaveValue('ana');
    await expect(u).toHaveAttribute('readonly', '');
    await expect(u).toHaveAttribute('autocomplete', 'username');
    await expect(u).not.toHaveAttribute('name', /.+/);
    await expect(u).toHaveAccessibleDescription("This is your username. You'll sign in with it.");
    const p = page.getByLabel('Choose a password', { exact: true });
    await expect(p).toHaveAttribute('autocomplete', 'new-password');
    await expect(p).toHaveAttribute('name', 'password');
    const again = page.getByLabel('Type it again');
    await expect(again).toHaveAttribute('autocomplete', 'new-password');
    await expect(again).not.toHaveAttribute('name', /.+/);
    await expect(page.locator('form')).toHaveAttribute('action', '/auth/set-password');
    await expect(page.locator('form')).toHaveAttribute('method', 'post');
    expect(await page.locator('input[name=secret]').evaluate((e) => (e as HTMLInputElement).value), 'the secret is not in the form until it is sent').toBe('');
    await expect(page.getByRole('button', { name: 'Save password', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Show' }).click();
    await expect(p).toHaveAttribute('type', 'text');
    await expect(again).toHaveAttribute('type', 'text');
  });

  test('the username is text: whatever it holds is never markup', async ({ page }) => {
    await page.goto(`/choose-password#s=${GOOD_SECRET}&u=${encodeURIComponent('<img src=x onerror=window.__pwned=1>')}`);
    await expect(page.getByLabel('Username')).toHaveValue('<img src=x onerror=window.__pwned=1>');
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  });

  for (const [name, a, b, words] of [
    ['under 12', 'a'.repeat(11), 'a'.repeat(11), 'Use at least 12 characters.'],
    ['over 256', 'a'.repeat(257), 'a'.repeat(257), 'Use at most 256 characters.'],
    ['two that differ', 'a'.repeat(12), 'a'.repeat(13), "Those two don't match."],
    ['11 emoji', '😀'.repeat(11), '😀'.repeat(11), 'Use at least 12 characters.'],
  ] as const)
    test(`${name}: "${words}" before anything is posted`, async ({ page }) => {
      await page.goto(LINK);
      await page.getByLabel('Choose a password', { exact: true }).fill(a);
      await page.getByLabel('Type it again').fill(b);
      await page.getByRole('button', { name: 'Save password', exact: true }).click();
      await expect(alertOf(page)).toHaveText(words);
      await expect(alertOf(page)).toBeFocused();
      expect(await posts(), 'nothing was posted').toEqual([]);
    });

  test('12 emoji (24 UTF-16 units) is long enough, and the password posted is exactly what was typed', async ({ page }) => {
    await page.goto(LINK);
    const pw = '😀'.repeat(12);
    await page.getByLabel('Choose a password', { exact: true }).fill(pw);
    await page.getByLabel('Type it again').fill(pw);
    await page.getByRole('button', { name: 'Save password', exact: true }).click();
    await expect(page).toHaveURL(`${PUBLIC}/`);
    expect(await posts()).toEqual([{ path: '/auth/set-password', origin: PUBLIC, fields: ['password', 'secret'] }]); // the username and the second box are not posted
  });

  test('success: a 303 to /, signed in, and the key is gone from this tab on the first signed-in page', async ({ page }) => {
    await page.goto(LINK);
    // the page keeps the key a moment after the load event, once it has started up
    await expect.poll(() => page.evaluate((k) => sessionStorage.getItem(k) !== null, KEY)).toBe(true);
    await page.getByLabel('Choose a password', { exact: true }).fill('a-long-enough-password');
    await page.getByLabel('Type it again').fill('a-long-enough-password');
    await page.getByRole('button', { name: 'Save password', exact: true }).click();
    await expect(page.getByRole('region', { name: "Today's brief" })).toBeVisible();
    await expect.poll(() => page.evaluate((k) => sessionStorage.getItem(k), KEY)).toBeNull();
    expect((await posts())[0]?.origin).toBe(PUBLIC);
    expect(await violations()).toEqual([]);
  });

  test('a server refusal comes back with its words and the form, from what this tab kept; trying again works', async ({ page }) => {
    await page.goto(LINK);
    await page.getByLabel('Choose a password', { exact: true }).fill('passwordpassword');
    await page.getByLabel('Type it again').fill('passwordpassword');
    await page.getByRole('button', { name: 'Save password', exact: true }).click();
    await expect(page).toHaveURL(`${PUBLIC}/choose-password?e=too_common`);
    await expect(alertOf(page)).toHaveText('That password is too common. Choose another.');
    await expect(page.getByLabel('Username')).toHaveValue('ana');
    expect(page.url()).not.toContain(GOOD_SECRET);
    await page.getByLabel('Choose a password', { exact: true }).fill('another-password-1');
    await page.getByLabel('Type it again').fill('another-password-1');
    await page.getByRole('button', { name: 'Save password', exact: true }).click();
    await expect(page).toHaveURL(`${PUBLIC}/`);
  });

  test('a link that has been used or expired: the words at once on load, no form, and the key deleted; and the same with no key and no fragment', async ({ page }) => {
    await page.goto(LINK);
    await page.getByLabel('Choose a password', { exact: true }).fill('a-long-enough-password');
    await page.getByLabel('Type it again').fill('a-long-enough-password');
    await page.getByRole('button', { name: 'Save password', exact: true }).click();
    await expect(page).toHaveURL(`${PUBLIC}/`);
    await page.context().clearCookies();
    await page.goto(LINK); // the same link again: the check says it is dead, before anything is typed
    await expect(alertOf(page)).toHaveText(DEAD);
    await expect(page.locator('form')).toHaveCount(0);
    expect(await page.evaluate((k) => sessionStorage.getItem(k), KEY)).toBeNull();
    // no key and no fragment: dead without asking
    const before = (await checks()).length;
    await page.goto('/choose-password');
    await expect(alertOf(page)).toHaveText(DEAD);
    await expect(page.locator('form')).toHaveCount(0);
    // a fragment that is not a link is no link
    await page.goto('/choose-password#s=short&u=ana');
    await expect(page.locator('form')).toHaveCount(0);
    expect((await checks()).length, 'a link with no secret or no username is not asked about').toBe(before);
  });

  test('a check that cannot be answered shows the form as before; the post then finds the link dead', async ({ page }) => {
    for (const status of [500, 403, 405, 413, 415]) {
      await page.route('**/auth/check-link', (r) => r.fulfill({ status, body: 'x' }));
      await page.goto(LINK);
      await expect(page.locator('form'), String(status)).toHaveCount(1);
      await expect(alertOf(page), String(status)).toHaveCount(0);
      await page.unroute('**/auth/check-link');
    }
    await page.route('**/auth/check-link', (r) => r.abort());
    await page.goto(LINK);
    await expect(page.locator('form')).toHaveCount(1);
    await page.unroute('**/auth/check-link');
    // the link was used up behind the page's back (the check says alive): the post says it is dead
    await page.goto(LINK);
    await page.getByLabel('Choose a password', { exact: true }).fill('a-long-enough-password');
    await page.getByLabel('Type it again').fill('a-long-enough-password');
    await page.getByRole('button', { name: 'Save password', exact: true }).click();
    await expect(page).toHaveURL(`${PUBLIC}/`);
    await page.context().clearCookies();
    await page.route('**/auth/check-link', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"link":"alive"}' }));
    await page.goto(LINK);
    await page.getByLabel('Choose a password', { exact: true }).fill('a-long-enough-password');
    await page.getByLabel('Type it again').fill('a-long-enough-password');
    await page.getByRole('button', { name: 'Save password', exact: true }).click();
    await expect(page).toHaveURL(`${PUBLIC}/choose-password?e=link_dead`);
    await expect(alertOf(page)).toHaveText(DEAD);
    await expect(page.locator('form')).toHaveCount(0);
  });

  test('a check answered 429 says the existing too-many words and keeps the form (the link may be alive)', async ({ page }) => {
    await page.goto(`/choose-password#s=${BUSY_SECRET}&u=ana`);
    await expect(alertOf(page)).toHaveText('Too many tries. Wait a minute, then try again.');
    await expect(page.locator('form')).toHaveCount(1);
    await expect(page.getByLabel('Username')).toHaveValue('ana');
    expect(await page.evaluate((k) => sessionStorage.getItem(k) !== null, KEY)).toBe(true);
  });

  test('every other ?e= is drawn with its words and, for the ones about the password, the form', async ({ page }) => {
    for (const [e, words] of [['too_short', 'Use at least 12 characters.'], ['too_long', 'Use at most 256 characters.'], ['too_common', 'That password is too common. Choose another.'], ['too_many', 'Too many tries. Wait a minute, then try again.']] as const) {
      await page.goto(LINK);
      await page.goto(`/choose-password?e=${e}`);
      await expect(alertOf(page), e).toHaveText(words);
      await expect(page.locator('form'), e).toHaveCount(1);
    }
    await page.goto('/choose-password?e=bogus'); // an unknown code is ignored: with a link kept in this tab, it is the form with no line
    await expect(alertOf(page)).toHaveCount(0);
    await expect(page.locator('form')).toHaveCount(1);
  });

  test('with storage blocked the secret is kept in memory for this load, and the form still works', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'sessionStorage', { get() { throw new DOMException('blocked', 'SecurityError'); } });
    });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(LINK);
    await expect(page.getByLabel('Username')).toHaveValue('ana');
    await page.getByLabel('Choose a password', { exact: true }).fill('a-long-enough-password');
    await page.getByLabel('Type it again').fill('a-long-enough-password');
    await page.getByRole('button', { name: 'Save password', exact: true }).click();
    await expect(page).toHaveURL(`${PUBLIC}/`);
    expect(errors).toEqual([]);
  });

  test('with JavaScript off the page cannot work: no form, the words for a dead link', async ({ browser }) => {
    const ctx = await browser.newContext({ baseURL: PUBLIC, javaScriptEnabled: false });
    const page = await ctx.newPage();
    await page.goto('/choose-password');
    await expect(page.locator('form')).toHaveCount(0);
    // (the words are in the page's own HTML, in a noscript, which a browser with scripts off shows)
    expect(await (await ctx.request.get('/choose-password')).text()).toContain("<noscript><p class=\"alert\">This link doesn't work. It may have been cut short when it was copied, already used, or be more than 3 days old. Ask for a new one.</p></noscript>");
    await ctx.close();
  });

  test('axe clean, no sideways scroll from 320 to 1280, with the form and with an error', async ({ page }) => {
    for (const path of [LINK, '/choose-password?e=link_dead']) {
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      expect(await axe(page), path).toEqual([]);
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 800 });
        expect(await noSideways(page), `${path} at ${width}`).toBeLessThanOrEqual(0);
      }
    }
    await page.goto(LINK);
    await page.getByLabel('Choose a password', { exact: true }).fill('short');
    await page.getByRole('button', { name: 'Save password', exact: true }).click();
    expect(await axe(page)).toEqual([]);
    await page.setViewportSize({ width: 320, height: 800 });
    expect(await noSideways(page)).toBeLessThanOrEqual(0);
  });

  test('every control is at least 44 tall, and the fields are 16 px', async ({ page }) => {
    await page.goto(LINK);
    for (const el of await page.locator('button, input:not([type=hidden])').all()) {
      expect((await el.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
    }
    expect(await page.getByLabel('Type it again').evaluate((e) => getComputedStyle(e).fontSize)).toBe('16px');
  });
});

test.describe('the zone: the browser says its own, once, while the person has none', () => {
  test.use({ timezoneId: 'Europe/Paris' });
  test.beforeEach(async ({ context }) => {
    await context.addCookies([{ name: 'nyx_dev', value: GOOD_SESSION, url: PUBLIC, httpOnly: true }]);
  });

  test('it is sent once to /zone, becomes PUT /api/settings with the browser\'s Origin, nothing else is sent, and the page asks again', async ({ page }) => {
    await setState({ shell: 'nozone' });
    await page.goto('/');
    await expect.poll(async () => (await writes()).length).toBe(1);
    expect(await writes()).toEqual([{ origin: PUBLIC, body: { time_zone: 'Europe/Paris' } }]);
    await expect.poll(async () => (await coreLog()).filter((l) => l === 'GET /api/me').length).toBeGreaterThanOrEqual(2); // invalidated: asked again
    await page.reload();
    await page.waitForLoadState('networkidle');
    expect((await writes()).length, 'once set, never again').toBe(1);
    expect(await violations()).toEqual([]);
  });

  test('a failure is silent and is not repeated in the same tab', async ({ page }) => {
    await setState({ shell: 'nozone', settings: 'fail' });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto('/');
    await expect.poll(async () => (await writes()).length).toBe(1);
    await tapTo(page, '/team');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('My team');
    await tapTo(page, '/');
    await expect(page.getByRole('region', { name: "Today's brief" })).toBeVisible();
    await page.waitForTimeout(500);
    expect((await writes()).length).toBe(1);
    await expect(page.getByRole('main')).not.toContainText(/went wrong|secret/);
    expect(errors).toEqual([]);
  });

  test('a person whose zone is set sends nothing', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    expect(await writes()).toEqual([]);
  });
});
