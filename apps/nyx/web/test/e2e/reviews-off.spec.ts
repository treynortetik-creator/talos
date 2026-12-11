import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { PR, PAGE, expect, reviewsSwitch, setState, test, writes } from './helpers.ts';

// The same build, run with NYX_REVIEWS=off (a second web app behind the same front: test/mock/front.ts). Suggesting a change still works; owners then decide through Claude.
const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);

test.beforeEach(async () => reviewsSwitch('off'));
test.afterEach(async () => reviewsSwitch('on'));

test('the Reviews link and its count are gone from the side list and from the phone tabs; the other links stay', async ({ page }) => {
  await setState({ shell: 'atlas', reviews: 'default' });
  await page.goto('/team');
  await expect(page.locator('a[href="/reviews"]')).toHaveCount(0);
  await expect(page.locator('.count')).toHaveCount(0);
  const wide = page.viewportSize()!.width >= 700;
  for (const href of ['/', '/team', '/company', '/search', ...(wide ? ['/settings'] : [])]) await expect(page.locator(`nav a[href="${href}"]:visible`).first()).toBeVisible();
  if (!wide) {
    await expect(page.locator('nav.tabs a')).toHaveCount(4);
    const w = (await page.locator('nav.tabs').boundingBox())!.width;
    for (const a of await page.locator('nav.tabs a').all()) expect((await a.boundingBox())!.width).toBeGreaterThan(w / 4 - 12);
  }
  expect(await axe(page)).toEqual([]);
});

test('/reviews and /reviews/:id answer "not found" inside the shell', async ({ page }) => {
  await setState({ shell: 'atlas', reviews: 'default' });
  for (const path of ['/reviews', '/reviews?show=yours', `/reviews/${PR(1)}`]) {
    const res = await page.goto(path);
    expect(res!.status(), path).toBe(404);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("There's no page here");
    await expect(page.locator('nav a[href="/team"]:visible').first()).toBeVisible();
  }
});

test('Mine has no reviews panel; the suggestions panel stays and opens the suggestion', async ({ page }) => {
  await setState({ shell: 'atlas', reviews: 'default' });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Reviews waiting on you' })).toHaveCount(0);
  await expect(page.getByText('Open reviews')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Your suggestions' })).toBeVisible();
  await expect(main(page).locator('a[href^="/suggestion/"]').first()).toBeVisible();
  expect(await axe(page)).toEqual([]);
});

test('suggesting still works: send, and a curator approves her own; and somebody else\'s suggestion has no review page', async ({ page }) => {
  await setState({ shell: 'atlasmember', reviews: 'default' });
  await page.goto(`${PAGE(43)}/suggest`);
  const body = page.getByRole('textbox', { name: 'With your change', exact: true });
  await body.fill((await body.inputValue()).replace('return labels.', 'return labels, and 45 days.'));
  await page.getByLabel('Why change it?', { exact: true }).fill('Finance changed it.');
  await page.getByLabel('Where does this come from?', { exact: true }).fill('Finance notes');
  await page.getByLabel('Source date', { exact: true }).fill('2026-12-07');
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page).toHaveURL(new RegExp(`/suggestion/${PR(101)}$`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sent to Alex Example');
  expect(await writes()).toHaveLength(1);
  await setState({ shell: 'atlas', reviews: 'default' });
  await page.goto(`/suggestion/${PR(4)}`);
  await page.getByRole('button', { name: 'Approve it myself' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText("You approved your own change; it's in the history");
  // the person who suggested it has its page; a decider who did not has none with Reviews off
  await page.goto(`/suggestion/${PR(1)}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText("There's no page here");
});

test('with Reviews off, signing in from /reviews or a review lands on Mine: no return_to is kept for them', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: PUBLIC });
  const page = await context.newPage();
  for (const path of ['/reviews', `/reviews/${PR(1)}`]) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/sign-in$/);
  }
  await page.goto(`/sign-in?return_to=${encodeURIComponent('/reviews')}`);
  await expect(page.locator('input[name=return_to]')).toHaveCount(0);
  await page.goto(`/sign-in?return_to=${encodeURIComponent('/team')}`);
  await expect(page.locator('input[name=return_to]').first()).toHaveValue('/team');
  await context.close();
});
