import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PAGE, expect, noSideways, plain, setState, test } from './helpers.ts';

const main = (page: Page) => page.getByRole('main');
/** The shell's own link to a place (the side list on a computer, the tabs on a phone), not the way back on the page. */
const nav = (page: Page, name: string) => page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name, exact: true });
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
// Atlas pages of the mock (test/mock/places.ts): 41 Refund limits (Ana, in date), 42 Refund letters (Ben, review in 7 days), 46 Old checklist (Ana, 7 days late), 48 Opening hours (Company, Ana)

test('a team page as a member: the place, who decides, "Suggest a change" as a link, and nothing to edit or delete', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(PAGE(41));
  await expect(page).toHaveTitle('Refund limits · Nyx');
  await expect(main(page).locator('.place')).toHaveText('My team, Atlas');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Refund limits');
  await expect(main(page)).toContainText('Who signs off on a large refund.');
  await expect(main(page)).toContainText('Ana owns this page. The owner or a curator decides.');
  // a real link to its screen, not a button
  await expect(page.getByRole('link', { name: 'Suggest a change' })).toHaveAttribute('href', `${PAGE(41)}/suggest`);
  await expect(page.getByRole('button', { name: 'Suggest a change' })).toHaveCount(0);
  await expect(page.getByText('Edit this page')).toHaveCount(0);
  await expect(page.getByText('Delete this page')).toHaveCount(0);
  await expect(page.getByText('Suggest it for My team')).toHaveCount(0);
  await expect(main(page)).not.toContainText(/\b(he|she|him|her|his|hers)\b/i);
  const facts = page.locator('dl.facts');
  await expect(facts).toContainText('OwnerAna');
  await expect(facts).toContainText('SourceExample notes');
  expect(plain(await facts.innerText())).toContain('Nov 18, 2026');
  expect(plain(await facts.innerText())).toContain('Feb 20, 2027');
  await expect(facts).toContainText('In date');
  await expect(nav(page, 'My team')).toHaveAttribute('aria-current', 'true');
  await expect(main(page).getByRole('link', { name: 'My team', exact: true })).toHaveAttribute('href', '/team');
  expect(await axe(page)).toEqual([]);
});

test('a team page I own: "You own this page."; a review date that has passed says how late, in amber', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.goto(PAGE(46));
  await expect(main(page)).toContainText('You own this page.');
  await expect(main(page)).not.toContainText('The owner or a curator decides');
  await expect(page.locator('dl.facts')).toContainText('OwnerYou');
  const review = page.locator('dl.facts > div').filter({ has: page.locator('dt', { hasText: /^Review by$/ }) });
  expect(plain(await review.innerText())).toContain('Dec 1, 2026');
  await expect(review.locator('.chip')).toHaveText('7 days late');
  await expect(review.locator('.chip')).toHaveClass(/chip-amber/);
  await expect(page.getByText('Edit this page')).toHaveCount(0);
  await expect(page.getByText('Delete this page')).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
});

test('a review that is coming up is still "In date" on the page', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.goto(PAGE(42));
  await expect(page.locator('dl.facts')).toContainText('In date');
  await expect(page.locator('dl.facts .chip')).not.toHaveClass(/chip-amber/);
});

test('a company page: "Company, [name]", and it is Company that is marked in the shell', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(PAGE(48));
  await expect(main(page).locator('.place')).toHaveText('Company, Example Co');
  await expect(main(page)).toContainText('Ana owns this page. The owner or a curator decides.');
  await expect(nav(page, 'Company')).toHaveAttribute('aria-current', 'true');
  await expect(main(page).getByRole('link', { name: 'Company', exact: true })).toHaveAttribute('href', '/company');
  await expect(page.getByText('Edit this page')).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
});

test('a row of the list opens its page, and the way back is the list', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto('/team');
  await main(page).getByRole('link', { name: 'Refund limits' }).click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(41)}$`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Refund limits');
  await main(page).getByRole('link', { name: 'My team', exact: true }).click();
  await expect(page).toHaveURL(/\/team$/);
});

test('on a phone: the facts are two across, and nothing scrolls sideways from 320 to 1280', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  await setState({ shell: 'atlasmember' });
  await page.goto(PAGE(46));
  await page.setViewportSize({ width: 390, height: 900 });
  const tops = new Set(await page.locator('dl.facts > div').evaluateAll((d) => d.map((e) => Math.round(e.getBoundingClientRect().top))));
  expect(tops.size).toBe(2);
  for (const width of [320, 390, 699, 700, 768, 820, 900, 1024, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await noSideways(page), `at ${width}`).toBeLessThanOrEqual(0);
  }
  expect(errors).toEqual([]);
});
