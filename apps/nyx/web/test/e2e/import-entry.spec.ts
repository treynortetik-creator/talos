// The ways into the import: a row in Settings, and the offer on a Mine with nothing in it. No entry in the navigation (its order is fixed).
import { expect, setState, test } from './helpers.ts';
import { axe } from './import-helpers.ts';

test.beforeEach(() => setState());

test.describe('the way in', () => {
  test('Settings has a row "Import notes" with its hint, to /import', async ({ page }) => {
    await page.goto('/settings');
    const row = page.getByRole('link', { name: /Import notes/ });
    await expect(row).toHaveAttribute('href', '/import');
    await expect(row).toContainText('Bring in a folder of notes or a zip');
    await row.click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Import notes');
    expect(await axe(page)).toEqual([]);
  });

  test('there is no entry in the navigation', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('navigation').getByRole('link', { name: /Import/ })).toHaveCount(0);
  });

  test('Mine with nothing in it offers it, for a new person and for one with no pages yet', async ({ page }) => {
    await setState({ mine: 'new', shell: 'zero' });
    await page.goto('/');
    await expect(page.getByRole('link', { name: 'Import notes' })).toHaveAttribute('href', '/import');
    await setState({ mine: 'empty' });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Bring in your notes' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Import notes' })).toHaveAttribute('href', '/import');
    await setState({ mine: 'arrived' });
    await page.goto('/');
    await expect(page.getByRole('link', { name: 'Import notes' })).toHaveCount(0);
  });
});
