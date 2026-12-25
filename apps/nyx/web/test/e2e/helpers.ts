import { type Page, request, test as base } from '@playwright/test';
import { CORE, PUBLIC } from '../../playwright.config.ts';
import { GOOD_SESSION } from '../mock/constants.ts';

export { expect } from '@playwright/test';

/** Every test starts signed in (the cookie the mock core accepts); a test of signing out clears it. */
export const test = base.extend({
  context: async ({ context }, use) => {
    await context.addCookies([{ name: 'nyx_dev', value: GOOD_SESSION, url: PUBLIC, httpOnly: true }]);
    await use(context);
  },
});

/** Sets what the mock core answers, for the test that follows. */
export async function setState(state: { shell?: string; mine?: string; settings?: string; setup?: string; briefs?: string; write?: string; search?: string; lists?: string; reviews?: string; failMe?: number; restore?: string; graph?: string; imports?: string } = {}): Promise<void> {
  const api = await request.newContext();
  await api.post(`http://127.0.0.1:${CORE}/__state`, { data: state });
  await api.dispose();
}

const peek = async <T = string[]>(path: string): Promise<T> => {
  const api = await request.newContext();
  const r = await (await api.get(`http://127.0.0.1:${CORE}${path}`)).json();
  await api.dispose();
  return r as T;
};
export const coreLog = (): Promise<string[]> => peek('/__log');
/** What the core saw done wrong: another cookie, an Authorization header, a bad Origin. */
export const violations = (): Promise<string[]> => peek('/__violations');
export const checks = (): Promise<{ path: string; origin: string | null; fields: string[] }[]> => peek('/__checks');
export const posts = (): Promise<{ path: string; origin: string | null; fields: string[] }[]> => peek('/__posts');
/** The page as the mock core holds it now (a save changes it). */
export const pageNow = (n: number): Promise<Record<string, any>> => peek(`/__page?id=${P(n)}`); // eslint-disable-line @typescript-eslint/no-explicit-any
/** Someone else saves a new version of the page (a conflict for whoever is editing from the old one). */
export async function someoneElseSaves(n: number, today = false): Promise<void> {
  const api = await request.newContext();
  await api.post(`http://127.0.0.1:${CORE}/__bump?id=${P(n)}${today ? '&when=now' : ''}`);
  await api.dispose();
}
/** The session ends: the next call of the web server to the core is answered 401. */
export async function expireSession(): Promise<void> {
  const api = await request.newContext();
  await api.post(`http://127.0.0.1:${CORE}/__expire`);
  await api.dispose();
}
export const writes = (): Promise<{ origin: string | null; body: unknown }[]> => peek('/__writes');

export const PAGE = (n: number): string => `/page/00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const P = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export const noSideways = (page: Page): Promise<number> => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);

/** Page text as a person reads it: no-break spaces are spaces. */
export const plain = (t: string): string => t.replace(/ /g, ' ');

/** A client-side move to an address, the way a tap on a link does it (the router handles it, no page load). */
export async function tapTo(page: Page, path: string): Promise<void> {
  await page.evaluate((href) => {
    const a = document.createElement('a');
    a.href = href;
    a.textContent = 'go';
    a.id = 'tap-to';
    document.body.append(a);
    a.click();
    a.remove();
  }, path);
}

/** Changes what the core does from now on, without starting again: `write`, or `failMe: 'next'` to fail the next /api/me once. */
export async function setNow(change: { write?: string; failMe?: 'next'; shell?: string; imports?: string }): Promise<void> {
  const api = await request.newContext();
  await api.post(`http://127.0.0.1:${CORE}/__set`, { data: change });
  await api.dispose();
}
/** A proposal's id in the mock core (test/mock/reviews.ts). */
export const PR = (n: number): string => `e41b6f08-2d77-4c53-b9a0-3f1d8a6c7${String(n).padStart(3, '0')}`;
/** The pages marked "Still right" so far. */
export const checkedPages = (): Promise<string[]> => peek('/__checked');
/** How many times the core was asked for the graph since the state was last set. */
export const graphCalls = (): Promise<number> => peek<number>('/__graph-calls');
