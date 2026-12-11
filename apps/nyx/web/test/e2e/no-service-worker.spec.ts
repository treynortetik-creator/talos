import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PAGE, expect, setState, test } from './helpers.ts';

test.beforeEach(() => setState());

const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : [join(dir, n)]));

test('the built client has no service worker file, and nothing in it registers one', () => {
  const all = files('build/client');
  expect(all.length).toBeGreaterThan(0);
  expect(all.filter((f) => /service-worker/i.test(f))).toEqual([]);
  for (const f of all.filter((n) => /\.(js|html|json)$/.test(n))) expect(readFileSync(f, 'utf8'), f).not.toMatch(/serviceWorker\.register|service-worker/);
});

test('no page registers one, and the address a worker would have is not there', async ({ page, request }) => {
  for (const path of ['/', '/team', PAGE(1)]) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length), path).toBe(0);
  }
  expect((await request.get('/service-worker.js')).status()).toBe(404);
});
