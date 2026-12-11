// The sign-in form against the real core, with a wrong password: the words, and return_to kept. (The right password is in consent.spec.ts.)
import { expect, test } from '@playwright/test';
import { isListed } from './env.ts';

test.skip(!isListed('signin'), 'NYX_REAL_ROUTES does not list signin');

// No trace here: a trace holds the session cookie and the typed password, and these groups sign in with a real one.
test.use({ trace: 'off' });

test('a wrong password shows the words and keeps return_to', async ({ browser }) => {
  const base = process.env.NYX_BASE_URL ?? '';
  const context = await browser.newContext({ baseURL: base });
  const page = await context.newPage();
  await page.goto('/sign-in?return_to=%2Fteam');
  await page.getByLabel('Username').fill(process.env.NYX_REAL_USER ?? 'nobody-here');
  await page.getByLabel('Password', { exact: true }).fill('a-wrong-password-value');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(`${base}/sign-in?e=no_match&return_to=%2Fteam`);
  await expect(page.getByRole('alert')).toHaveText("That username and password don't match.");
  await expect(page.locator('input[name=return_to]')).toHaveValue('/team');
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
  await context.close();
});
