import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PAGE, expect, noSideways, setState, test } from './helpers.ts';
import { PUBLIC } from '../../playwright.config.ts';

test.beforeEach(() => setState());
const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);

test('my own page: place, title, one line, my actions, facts, linked from, history', async ({ page }) => {
  await page.goto(PAGE(1));
  await expect(page.getByRole('link', { name: 'Mine', exact: true }).first()).toBeVisible();
  await expect(main(page)).toContainText('Mine, only you can see this');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Phone cover over the break');
  await expect(main(page)).toContainText("Who answers the phones from December 21 to January 2, and what's still open.");
  // Edit is a real link to the editor; the others have no screen yet and are plain text, not links and not buttons (ruled)
  await expect(page.getByRole('link', { name: 'Edit this page' })).toHaveAttribute('href', /\/page\/0{8}-0000-4000-8000-0{11}1\/edit$/);
  for (const t of ['Suggest it for My team', 'See older versions']) {
    await expect(page.getByText(t, { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: t })).toHaveCount(0);
    await expect(page.getByRole('link', { name: t })).toHaveCount(0);
  }
  await expect(page.getByRole('button', { name: 'Delete this page' })).toBeVisible();
  await expect(main(page)).not.toContainText("It moves to Deleted for 30 days, then it's gone."); // (a line the ruling gave for a screen that is not this one)
  await expect(page.getByText('Suggest a change')).toHaveCount(0);
  const facts = page.locator('dl.facts');
  await expect(facts).toContainText('OwnerYou');
  await expect(facts.getByRole('link', { name: 'Chat with Lucinda Varga' })).toHaveAttribute('href', 'https://chat.example.test/c/9');
  await expect(facts).toContainText('Dec 7, 2026');
  await expect(facts).toContainText('CheckedDec 8, 2026');
  await expect(facts).toContainText('Review byJan 4, 2027 In date');
  const linked = page.getByRole('region', { name: 'Linked from' });
  await expect(linked.getByRole('link', { name: 'Weekend door cover' })).toHaveAttribute('href', /\/page\/0{8}-0000-4000-8000-0{11}2$/);
  await expect(linked).toContainText('My team');
  await expect(linked).toContainText('Company');
  const history = page.getByRole('region', { name: 'History' });
  await expect(history).toContainText('Version 3, saved by you');
  await expect(history).toContainText('Dec 8, 2026, 6:41 AM');
  await expect(main(page).getByRole('heading', { name: 'What was said' })).toBeVisible();
  await expect(main(page).locator('blockquote')).toContainText('We can do nine to three');
  expect(await axe(page)).toEqual([]);
});

test('page links: one the server resolved is a link to its page, one it did not is the same words and no link; the browser asks nobody', async ({ page }) => {
  const calls: string[] = [];
  page.on('request', (r) => calls.push(r.url()));
  await page.goto(PAGE(1));
  await page.waitForLoadState('networkidle');
  const first = page.locator('.rich > p').first();
  await expect(first).toContainText('See Weekend door cover and the office calendar.');
  await expect(first).not.toContainText('[[');
  await expect(first.getByRole('link')).toHaveCount(1);
  await expect(first.getByRole('link', { name: 'Weekend door cover' })).toHaveAttribute('href', /\/page\/0{8}-0000-4000-8000-0{11}2$/);
  await expect(first.getByText('the office calendar')).toBeVisible();
  expect(calls.filter((u) => /\/api\/|:44940/.test(u))).toEqual([]);
  expect(await axe(page)).toEqual([]);
  await first.getByRole('link', { name: 'Weekend door cover' }).click();
  await expect(page).toHaveURL(/\/page\/0{8}-0000-4000-8000-0{11}2$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Returns: the window for sending back');
});

test('just saved: the note, in the person\'s time, only when the save left it (a cookie, said once), never because of an address', async ({ page, context }) => {
  await page.goto(`${PAGE(1)}?saved=1`);
  await expect(page.getByText('Saved at')).toHaveCount(0); // an address cannot say it
  await context.addCookies([{ name: 'nyx-flash', value: `saved:${PAGE(1).slice(6)}`, url: PUBLIC }]);
  await page.goto(PAGE(1));
  const note = page.getByRole('status').filter({ hasText: 'Saved at' });
  await expect(note).toContainText('Saved at 6:41 AM');
  await expect(note).toContainText('Your Claude reads this version from now on. The old one is in History.');
  expect(await axe(page)).toEqual([]);
  await page.goto(PAGE(1)); // said once: the cookie was taken back
  await expect(page.getByText('Saved at')).toHaveCount(0);
  expect((await context.cookies()).find((c) => c.name === 'nyx-flash')).toBeUndefined();
  // a note for another page is not said on this one
  await context.addCookies([{ name: 'nyx-flash', value: `saved:${PAGE(5).slice(6)}`, url: PUBLIC }]);
  await page.goto(PAGE(1));
  await expect(page.getByText('Saved at')).toHaveCount(0);
});

test('a shared page that disagrees: the amber panel, both sides, and who decides', async ({ page }) => {
  await page.goto(PAGE(2));
  await expect(main(page)).toContainText('My team, Dispatch');
  await expect(page.getByRole('button', { name: 'Suggest a change' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Suggest a change' })).toHaveAttribute('href', `${PAGE(2)}/suggest`);
  await expect(main(page)).toContainText('Dov Pellegrin owns this page. The owner or a curator decides.');
  const d = page.getByRole('region', { name: 'This page disagrees with another page' });
  await expect(d).toContainText('Both stay as they are until an owner or curator decides which is right. Until then, check with Dov Pellegrin or Odette Marsh before you rely on it.');
  await expect(d).toContainText('This page, My team');
  await expect(d).toContainText('Returns policy, Company');
  await expect(d).toContainText('Unopened shelving: 30 days to send back, desks 14.');
  await expect(d).toContainText('Unopened shelving: 45 days to send back.');
  await expect(d).toContainText('Source dated Sep 2, 2026, checked Sep 3, 2026');
  await expect(d).toContainText('Owner: Dov Pellegrin');
  await expect(d).toContainText('Source dated Nov 16, 2026, checked Nov 17, 2026');
  await expect(d).toContainText('Owner: Odette Marsh');
  await expect(d.getByRole('link', { name: 'Open Returns policy' })).toHaveAttribute('href', /\/page\/0{8}-0000-4000-8000-0{11}3$/);
  await expect(page.locator('dl.facts')).toContainText('Review byDec 1, 2026 7 days late');
  await expect(page.getByText('Edit this page')).toHaveCount(0);
  await expect(page.getByText('Delete this page')).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
});

test('a company page, and a team page: "[owner] owns this page. The owner or a curator decides." and never a pronoun', async ({ page }) => {
  await page.goto(PAGE(3));
  await expect(main(page)).toContainText('Company, Quillon Works');
  await expect(main(page)).toContainText('Odette Marsh owns this page. The owner or a curator decides.');
  await expect(page.getByRole('link', { name: 'Company', exact: true }).first()).toBeVisible();
  await page.goto(PAGE(4));
  await expect(main(page)).toContainText('Sunniva Roe owns this page. The owner or a curator decides.');
  for (const id of [1, 2, 3, 4, 5]) {
    await page.goto(PAGE(id));
    await expect(main(page)).not.toContainText(/\b(he|she|him|her|his|hers)\b/i);
  }
  // a source that is not https is text, not a link
  await page.goto(PAGE(4));
  await expect(page.locator('dl.facts').getByRole('link')).toHaveCount(0);
  await expect(page.locator('dl.facts')).toContainText(/Finance chat, Oct.12,.2026/);
});

test('my own page never shows my own name as its owner: "You"', async ({ page }) => {
  await page.goto(PAGE(1));
  await expect(main(page)).not.toContainText('Tamsin Okafor');
  await expect(page.locator('dl.facts')).toContainText('OwnerYou');
});

test('"Open Returns policy" is full width on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(PAGE(2));
  const open = (await page.getByRole('link', { name: 'Open Returns policy' }).boundingBox())!;
  const panel = (await page.locator('.disagree').boundingBox())!;
  expect(open.width).toBeGreaterThan(panel.width - 60);
});

test('the one line and the page text are as wide as the board draws them (34 and 36 times their own type size)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(PAGE(2));
  const line = (await page.locator('p.line').boundingBox())!;
  expect(Math.round(line.width)).toBeLessThanOrEqual(680); // 34 x 20
  const para = (await page.locator('.rich > p').first().boundingBox())!;
  expect(para.width).toBeGreaterThan(590);
  expect(Math.round(para.width)).toBeLessThanOrEqual(648); // 36 x 18
});

test('page text is untrusted: nothing in it becomes markup, script or a bad link', async ({ page }) => {
  const dialogs: string[] = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); void d.dismiss(); });
  await page.goto(PAGE(5));
  await page.waitForLoadState('networkidle');
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  expect(dialogs).toEqual([]);
  const text = page.locator('.rich');
  await expect(text).toContainText('<script>window.__pwned=1</script>');
  await expect(text).toContainText('<img src=x onerror="window.__pwned=1">');
  await expect(text.locator('script, img, iframe, object, embed')).toHaveCount(0);
  await expect(text.locator('strong')).toHaveText('bold');
  const hrefs = await text.locator('a').evaluateAll((as) => as.map((a) => a.getAttribute('href')));
  expect(hrefs).toEqual(['https://example.test/ok']);
  await expect(text).toContainText('click me');
  await expect(text.locator('[onerror], [onclick]')).toHaveCount(0);
});

test('a page that is not there, and one you may not see, answer the same 404 in the same words', async ({ page }) => {
  const seen: [number, string][] = [];
  for (const path of [PAGE(9), PAGE(10), '/page/not-an-id', '/page/00000000-0000-4000-8000-000000000999']) {
    const res = (await page.goto(path))!;
    seen.push([res.status(), (await main(page).innerText()).trim()]);
  }
  expect(seen.map((s) => s[0])).toEqual([404, 404, 404, 404]);
  expect(new Set(seen.map((s) => s[1]))).toEqual(new Set(["There's no page here"]));
});

test('the facts row is 4 across on a computer and 2 across on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(PAGE(1));
  const tops = async () => new Set(await page.locator('dl.facts > div').evaluateAll((d) => d.map((e) => Math.round(e.getBoundingClientRect().top))));
  expect((await tops()).size).toBe(1);
  await page.setViewportSize({ width: 390, height: 900 });
  expect((await tops()).size).toBe(2);
});

test('keyboard: every link on a page can be reached and the focus ring shows', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', 'Safari moves Tab to links only when the person turns that on');
  await page.goto(PAGE(2));
  const link = page.getByRole('link', { name: 'Open Returns policy' });
  await link.focus();
  await expect(link).toBeFocused();
  expect(await link.evaluate((e) => getComputedStyle(e).outlineWidth)).toBe('3px');
  expect(await link.evaluate((e) => getComputedStyle(e).outlineOffset)).toBe('2px');
});

test('odd but valid pages draw: an empty title, a disagreeing page called "This page", the same related page twice, a title that turns text around', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(PAGE(15));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Untitled');
  await expect(page).toHaveTitle('Untitled · Nyx');
  const d = page.getByRole('region', { name: 'This page disagrees with another page' });
  await expect(d).toContainText('This page, My team');
  await expect(d).toContainText('This page, Company');
  await expect(page.getByRole('region', { name: 'Linked from' }).getByRole('link')).toHaveCount(2);
  expect(await page.locator('h1 bdi').count()).toBe(1);
  expect(errors).toEqual([]);
});

test('a text longer than we read ends with a line that says so, not with an error', async ({ page }) => {
  const res = (await page.goto(PAGE(16)))!;
  expect(res.status()).toBe(200);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('A page of great length');
  await expect(page.locator('.rich')).toContainText('Start of the text.');
  await expect(page.locator('.rich .cut')).toHaveText('The rest of this page is too long to show here.');
});

/** The text of an element as lines, as the browser laid it out: each line is what its characters say. */
const linesOf = (page: Page, selector: string) =>
  page.locator(selector).evaluate((el) => {
    const out: { top: number; text: string }[] = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = n as Text;
      for (let i = 0; i < t.data.length; i++) {
        const r = document.createRange();
        r.setStart(t, i);
        r.setEnd(t, i + 1);
        const rects = r.getClientRects();
        if (!rects.length || !t.data[i]!.trim()) continue;
        const top = Math.round(rects[0]!.top);
        const last = out.find((l) => Math.abs(l.top - top) < 4);
        if (last) last.text += t.data[i];
        else out.push({ top, text: t.data[i]! });
      }
    }
    return out.sort((a, b) => a.top - b.top).map((l) => l.text);
  });

for (const width of [320, 390]) {
  for (const [n, linked] of [[17, true], [18, false], [1, true], [4, false]] as const) {
    test(`the Source fact at ${width} wide, ${linked ? 'with' : 'with no'} link (page ${n}): a comma never starts a line or stands alone`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(PAGE(n));
      await page.waitForLoadState('networkidle');
      const dd = '.facts > div:has(dt:text-is("Source")) dd';
      const lines = await linesOf(page, dd);
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line.startsWith(','), `a line starts with a comma: ${JSON.stringify(lines)}`).toBe(false);
        expect(line.replace(/[\s ]/g, ''), `a comma stands alone: ${JSON.stringify(lines)}`).not.toBe(',');
      }
      if (linked) {
        // with a link the date is on its own line, with no comma at all
        expect(lines.at(-1)).toBe('Dec7,2026'); // (the lines are read without their spaces)
        await expect(page.locator(`${dd} a`)).toHaveCount(1);
        expect(((await page.locator(dd).innerText()).match(/,/g) ?? []).length, 'only the date has a comma').toBe(1);
      }
      expect(await noSideways(page)).toBeLessThanOrEqual(0);
    });
  }
}

// Every width from 300 to 900: with the owner there or not, a link or none, a comma is never first on a line, never alone, and a link's date is its own line.
test('the Source fact from 300 to 900 wide: no comma starts a line or stands alone; with a link the date is its own line and has no comma before it', async ({ page }) => {
  for (const [n, owner, linked] of [[17, true, true], [18, true, false], [1, true, true], [4, true, false], [17, false, true], [18, false, false]] as const) {
    await page.goto(PAGE(n));
    if (!owner) await page.locator('.facts > div').filter({ has: page.locator('dt', { hasText: /^Owner$/ }) }).evaluate((e) => e.remove()); // (the Owner fact taken away: the selector must not need it)
    for (let width = 300; width <= 900; width += 20) {
      await page.setViewportSize({ width, height: 900 });
      const dd = '.facts > div:has(dt:text-is("Source")) dd';
      const lines = await linesOf(page, dd);
      for (const line of lines) {
        expect(line.startsWith(','), `page ${n} at ${width}: ${JSON.stringify(lines)}`).toBe(false);
        expect(line.replace(/[\s ]/g, ''), `page ${n} at ${width}: ${JSON.stringify(lines)}`).not.toBe(',');
      }
      if (linked) {
        expect(lines.at(-1), `page ${n} at ${width}`).toBe('Dec7,2026');
        expect(((await page.locator(dd).innerText()).match(/,/g) ?? []).length, `page ${n} at ${width}: only the date has a comma`).toBe(1);
      }
    }
  }
});

test('a source with a name and no date (date: null): the name alone, no stray comma and no date, with a link and without', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(PAGE(20));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Source with no date');
  const src = page.locator('dl.facts > div', { has: page.getByText('Source', { exact: true }) });
  expect((await src.locator('dd').innerText()).trim()).toBe('Chat with the dispatch group');
  await expect(page.locator('dl.facts')).toContainText('CheckedDec 8, 2026');
  await expect(page.locator('dl.facts time')).toHaveCount(2); // (checked, and review by: none for the source)
  expect(await axe(page)).toEqual([]);
  await page.goto(PAGE(21));
  const linked = page.locator('dl.facts > div', { has: page.getByText('Source', { exact: true }) });
  await expect(linked.getByRole('link', { name: 'Dispatch group notes' })).toHaveAttribute('href', 'https://chat.example.test/c/21');
  await expect(linked.locator('time')).toHaveCount(0);
  expect((await linked.locator('dd').innerText()).trim()).toBe('Dispatch group notes');
  expect(errors).toEqual([]);
});
