import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PAGE, expect, plain, setState, test } from './helpers.ts';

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

