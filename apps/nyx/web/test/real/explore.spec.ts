// The Explore screens against the REAL core (seeded by scripts/e2e-seed.ts): ana (curator of Atlas and of the company), ben (a member of Atlas), cleo (in no team).
// The seed's pages and their links: the company's "Refund policy" and "Refund letters" link to each other; Atlas's "Refund limits" links to both of them, "Weekend cover" to
// "Refund limits", "Old checklist" to "Weekend cover"; ana's own "Ana notes" links to "Refund limits"; ben's and cleo's own pages are theirs alone. The graph is the core's own
// GET /api/graph, read on the web server: what the page shows is compared with what the core says to the same person. Nothing here makes or changes anything.
import { type APIRequestContext, type Browser, type BrowserContext, type Page, type PlaywrightWorkerArgs, expect, test } from '@playwright/test';
import { cookieName, isListed } from './env.ts';

test.skip(!isListed('graph'), 'NYX_REAL_ROUTES does not list graph');

const base = (): string => process.env.NYX_BASE_URL ?? '';
const origin = (): string => new URL(base()).origin;
const core = (): string => process.env.NYX_CORE_URL ?? '';
type Playwright = PlaywrightWorkerArgs['playwright'];

async function signInAs(browser: Browser, handle: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: base() });
  const page = await context.newPage();
  await page.goto(`/auth/dev?user=${handle}&return_to=/`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mine');
  await page.waitForLoadState('networkidle');
  return { context, page };
}

/** A call to the core's API, as the person: the session cookie from their context and the Origin the core checks (the edge does not route /api). */
async function coreFor(playwright: Playwright, context: BrowserContext): Promise<APIRequestContext> {
  const cookie = (await context.cookies(base())).find((c) => c.name === cookieName(base()));
  if (!cookie) throw new Error('the signed-in context has no session cookie');
  return playwright.request.newContext({ baseURL: core(), extraHTTPHeaders: { Origin: origin(), Cookie: `${cookie.name}=${cookie.value}` } });
}

type Graph = { nodes: { id: string; title: string; place: { kind: string; id: string; name: string } }[]; edges: { from: string; to: string }[]; total: number; truncated: boolean };
type Me = { teams: { id: string; name: string }[] };
const graphOf = async (api: APIRequestContext): Promise<Graph> => {
  const r = await api.get('/api/graph');
  expect(r.status()).toBe(200);
  return (await r.json()) as Graph;
};
const meOf = async (api: APIRequestContext): Promise<Me> => (await (await api.get('/api/me')).json()) as Me;

const list = (page: Page) => page.getByRole('region', { name: 'Pages as a list' });
/** A page's own row on the list (not the rows inside other pages' fold-outs, which link to it too). */
const row = (page: Page, title: string) => list(page).locator('ul.pages > li').filter({ has: page.locator(':scope > a.page-link', { hasText: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) });
/** The titles a page links to, from its fold-out on the list. */
async function linksTo(page: Page, title: string): Promise<string[]> {
  const r = row(page, title);
  await r.locator('summary').click();
  const block = r.locator('details');
  const heading = block.getByText('Links to', { exact: true });
  if ((await heading.count()) === 0) return [];
  return block.locator('h5:has-text("Links to") + ul a').allInnerTexts();
}

test.describe('graph', () => {
  test('ana\'s graph holds the seed\'s pages and their real links, as the core says them to her', async ({ browser, playwright }) => {
    const { context, page } = await signInAs(browser, 'ana');
    const api = await coreFor(playwright, context);
    try {
      const g = await graphOf(api);
      await page.goto('/explore/graph');
      await expect(page.locator('#graph-meta')).toContainText(`${g.total} page`);
      for (const title of ['Refund policy', 'Refund letters', 'Refund limits', 'Weekend cover', 'Old checklist', 'Ana notes']) await expect(row(page, title)).toBeVisible();
      // the links the seed wrote, which the core resolved
      expect((await linksTo(page, 'Refund limits')).sort()).toEqual(['Refund letters', 'Refund policy']);
      expect(await linksTo(page, 'Weekend cover')).toEqual(['Refund limits']);
      expect(await linksTo(page, 'Old checklist')).toEqual(['Weekend cover']);
      expect(await linksTo(page, 'Ana notes')).toEqual(['Refund limits']);
      expect(await linksTo(page, 'Refund policy')).toEqual(['Refund letters']);
      // and every edge the core says is in the page: the same number of links as the core's (a page linking to itself is not drawn)
      const drawn = g.edges.filter((e) => e.from !== e.to).length;
      await expect(page.locator('#graph-meta')).toContainText(`${drawn} link`);
      // other people's own pages are not hers
      for (const title of ['Ben notes', 'Cleo notes']) await expect(list(page).getByRole('link', { name: title })).toHaveCount(0);
      expect(JSON.stringify(g)).not.toContain('Ben notes');
    } finally {
      await api.dispose();
      await context.close();
    }
  });

  test('a team that is not yours is a 404 on the graph, as it is on its list: cleo asking about Atlas, and anyone asking about a team that is not there', async ({ browser, playwright }) => {
    const ana = await signInAs(browser, 'ana');
    const anaApi = await coreFor(playwright, ana.context);
    const cleo = await signInAs(browser, 'cleo');
    const cleoApi = await coreFor(playwright, cleo.context);
    try {
      const atlas = (await meOf(anaApi)).teams[0]!.id;
      const res = await cleo.page.goto(`/explore/graph?place=team:${atlas}`);
      expect(res!.status()).toBe(404);
      await expect(cleo.page.getByRole('heading', { level: 1 })).toHaveText("There's no page here");
      // the core itself says the same to cleo, and says nothing of what is there
      expect((await cleoApi.get(`/api/graph?place=team:${atlas}`)).status()).toBe(404);
      const none = await ana.page.goto('/explore/graph?place=team:11111111-aaaa-4aaa-8aaa-000000000090');
      expect(none!.status()).toBe(404);
      // ana may ask about her own team, and the page is the team's
      const own = await ana.page.goto(`/explore/graph?place=team:${atlas}`);
      expect(own!.status()).toBe(200);
      await expect(list(ana.page).getByRole('link', { name: 'Weekend cover' })).toBeVisible();
      await expect(list(ana.page).getByRole('link', { name: 'Ana notes' })).toHaveCount(0);
    } finally {
      await anaApi.dispose();
      await cleoApi.dispose();
      await ana.context.close();
      await cleo.context.close();
    }
  });

  test('cleo does not see Atlas\'s pages: not in the list, and not in what the page was sent', async ({ browser, playwright }) => {
    const { context, page } = await signInAs(browser, 'cleo');
    const api = await coreFor(playwright, context);
    try {
      const g = await graphOf(api);
      expect(g.nodes.filter((n) => n.place.kind === 'team')).toEqual([]);
      await page.goto('/explore/graph');
      const html = await page.content();
      for (const title of ['Refund limits', 'Weekend cover', 'Old checklist', 'Ana notes', 'Ben notes']) {
        await expect(list(page).getByRole('link', { name: title })).toHaveCount(0);
        expect(html, title).not.toContain(title);
      }
      // what she may read is there: the company's pages and her own
      for (const title of ['Refund policy', 'Refund letters', 'Cleo notes']) await expect(list(page).getByRole('link', { name: title, exact: true })).toBeVisible();
      // the tree says the same
      await page.goto('/explore');
      await expect(page.getByRole('main').getByRole('link', { name: 'Weekend cover' })).toHaveCount(0);
      await expect(page.getByRole('main').getByRole('heading', { level: 2 })).toHaveCount(2);
    } finally {
      await api.dispose();
      await context.close();
    }
  });

  test('ben sees Atlas\'s pages and his own, and none of ana\'s own', async ({ browser, playwright }) => {
    const { context, page } = await signInAs(browser, 'ben');
    const api = await coreFor(playwright, context);
    try {
      const g = await graphOf(api);
      await page.goto('/explore/graph');
      for (const title of ['Refund limits', 'Weekend cover', 'Ben notes']) await expect(row(page, title)).toBeVisible();
      await expect(list(page).getByRole('link', { name: 'Ana notes' })).toHaveCount(0);
      expect(JSON.stringify(g)).not.toContain('Ana notes');
      expect((await linksTo(page, 'Ben notes')).sort()).toEqual(['Refund limits', 'Refund policy']);
    } finally {
      await api.dispose();
      await context.close();
    }
  });
});
