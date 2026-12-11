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
/** What the core saw of the import: the uploads (their parts, place, size and who sent them), the writes (commit, release, cancel, undo) and the runs. */
export const importLog = (): Promise<{ uploads: { origin: string | null; contentType: string; contentLength: string | null; cookieNames: string[]; parts: { name: string; filename: string | null }[]; place: string | null; bytes: number; answered: number | null }[]; writes: { do: string; id: string; paths?: string[] }[]; runs: { id: string; state: string }[] }> => peek('/__imports');
/** Lets an upload the core is holding (state `stall` or `hold`) go on. */
export async function releaseUpload(): Promise<void> {
  const api = await request.newContext();
  await api.post(`http://127.0.0.1:${CORE}/__import-release`);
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

/**
 * WebKit has no clipboard permission to grant, so the clipboard is replaced before the page's own scripts run: a recorder (`ok`), one that
 * refuses (`reject`), one that throws (`throw`), or none at all (`none`, as on an address that is not secure). It also records whether the tap
 * was still in force when the copy was asked for (`navigator.userActivation`), which is what Safari insists on.
 */
export type ClipboardMode = 'ok' | 'reject' | 'throw' | 'none';
export async function fakeClipboard(page: Page, mode: ClipboardMode = 'ok'): Promise<void> {
  await page.addInitScript((m) => {
    const w = window as unknown as { __copied: string[]; __active: (boolean | undefined)[] };
    w.__copied = [];
    w.__active = [];
    const writeText = (t: string): Promise<void> => {
      w.__active.push(navigator.userActivation?.isActive);
      if (m === 'throw') throw new DOMException('no', 'NotAllowedError');
      if (m === 'reject') return Promise.reject(new DOMException('no', 'NotAllowedError'));
      w.__copied.push(t);
      return Promise.resolve();
    };
    Object.defineProperty(navigator, 'clipboard', { value: m === 'none' ? undefined : { writeText }, configurable: true });
  }, mode);
}
export const copiedTexts = (page: Page): Promise<string[]> => page.evaluate(() => (window as unknown as { __copied: string[] }).__copied);
export const copyAsked = (page: Page): Promise<(boolean | undefined)[]> => page.evaluate(() => (window as unknown as { __active: (boolean | undefined)[] }).__active);
export const selectedText = (page: Page): Promise<string> => page.evaluate(() => String(getSelection()));

/** Time stands still from the start of the page, until the test moves it (a poll or a 3-second note then happens exactly when the test says). */
export async function frozenClock(page: Page): Promise<void> {
  await page.clock.install({ time: new Date('2026-12-08T09:00:00+09:00') });
  await page.clock.pauseAt(new Date('2026-12-08T09:00:01+09:00'));
}

/** How many times the core was asked for the set-up answer since the state was last set. */
export const setupAsks = async (): Promise<number> => (await coreLog()).filter((l) => l === 'GET /api/setup-status').length;

/** The tab being hidden or shown, as the page's own code sees it. */
export const tabIs = (page: Page, state: 'hidden' | 'visible'): Promise<void> =>
  page.evaluate((s) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);

/** Changes what the core does from now on, without starting again: `write`, or `failMe: 'next'` to fail the next /api/me once. */
export async function setNow(change: { write?: string; failMe?: 'next'; shell?: string; imports?: string }): Promise<void> {
  const api = await request.newContext();
  await api.post(`http://127.0.0.1:${CORE}/__set`, { data: change });
  await api.dispose();
}
/** A proposal's id in the mock core (test/mock/reviews.ts). */
export const PR = (n: number): string => `e41b6f08-2d77-4c53-b9a0-3f1d8a6c7${String(n).padStart(3, '0')}`;
/** Someone else acts: decides the proposal, makes its writer change the words (a new revision), or saves its page again. */
export async function someoneElse(id: string, what: 'decides' | 'rejects' | 'asks' | 'unknown' | 'revises' | 'moves'): Promise<void> {
  const api = await request.newContext();
  await api.post(`http://127.0.0.1:${CORE}/__other?id=${id}&do=${what}`);
  await api.dispose();
}
/** The pages marked "Still right" so far. */
export const checkedPages = (): Promise<string[]> => peek('/__checked');

/**
 * Which web app the front sends everything to: the plain one (Reviews on, History off, Explore on), the one run with NYX_REVIEWS=off, the one run with NYX_HISTORY=on, or the one run with NYX_GRAPH=off.
 * The switches are read when a web app starts, so each setting is its own web app behind the same front (one small extra process each, the same build).
 */
export async function webSwitch(to: 'on' | 'off' | 'history' | 'graphoff'): Promise<void> {
  const api = await request.newContext();
  await api.post(`${PUBLIC}/__front/web?to=${to}`);
  await api.dispose();
}
/** Reviews on (the default), or the one run with NYX_REVIEWS=off. */
export const reviewsSwitch = (to: 'on' | 'off'): Promise<void> => webSwitch(to);
/** How many times the core was asked for the graph since the state was last set. */
export const graphCalls = (): Promise<number> => peek<number>('/__graph-calls');
