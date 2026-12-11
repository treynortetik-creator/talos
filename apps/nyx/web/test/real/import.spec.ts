// The guided import against the REAL core (group `import`): ana brings in the core's fixture folder as a zip (the file NYX_IMPORT_ZIP names: the core's
// scripts/import-e2e-zip.ts makes it from test/fixtures/import-e2e/), checks it, releases what can be released, brings it in, undoes it, and brings the same zip in again.
// It runs through the web app's POST /import/upload and the edge's 200 MB path in front of it. What it makes it takes back: every import it starts is committed and undone,
// or cancelled, in a finally.
// The counts below are the core's own for that fixture (pinned by a core test).
import { type APIRequestContext, type Browser, type BrowserContext, type Page, type PlaywrightWorkerArgs, expect, test } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';
import { cookieName, isListed } from './env.ts';

/**
 * The projects run one after another on the same database and the same person, and an undo puts a project's pages away: the same zip then comes back as "changed". A zip is never
 * stripped of its top folder by the core, so each project (and each run) brings the fixture inside its own folder: the pages stay apart, and the exact counts hold. This is a tiny
 * zip reader and writer on node's own zlib (no package is added).
 */
const RUN = Math.random().toString(16).slice(2, 8);
function readZip(buf: Buffer): { name: string; data: Buffer }[] {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error('not a zip');
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const out: { name: string; data: Buffer }[] = [];
  for (let i = 0; i < count; i += 1) {
    const method = buf.readUInt16LE(at + 10);
    const size = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentLen = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen);
    const dataAt = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(dataAt, dataAt + size);
    out.push({ name, data: method === 8 ? inflateRawSync(raw) : Buffer.from(raw) });
    at += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}
function writeZip(entries: { name: string; data: Buffer }[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const body = deflateRawSync(e.data);
    const crc = crc32(e.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(0x0800, 8);
    head.writeUInt16LE(8, 10);
    head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(body.length, 20);
    head.writeUInt32LE(e.data.length, 24);
    head.writeUInt16LE(name.length, 28);
    head.writeUInt32LE(offset, 42);
    central.push(head, name);
    parts.push(local, name, body);
    offset += 30 + name.length + body.length;
  }
  const dir = Buffer.concat(central);
  const tail = Buffer.alloc(22);
  tail.writeUInt32LE(0x06054b50, 0);
  tail.writeUInt16LE(entries.length, 8);
  tail.writeUInt16LE(entries.length, 10);
  tail.writeUInt32LE(dir.length, 12);
  tail.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, tail]);
}
/** The fixture zip with every entry inside `<prefix>/`, written to this test's own output folder. */
function prefixedZip(prefix: string): string {
  const entries = readZip(readFileSync(zipPath())).map((e) => ({ name: `${prefix}/${e.name}`, data: e.data }));
  const dir = test.info().outputPath();
  mkdirSync(dir, { recursive: true });
  const path = `${dir}/${prefix}.zip`;
  writeFileSync(path, writeZip(entries));
  return path;
}
/** This project's own folder in this run. */
const prefixOf = (): string => `${test.info().project.name}-${RUN}`;

test.skip(!isListed('import'), 'NYX_REAL_ROUTES does not list import');

/** The core's own fixture, pinned by a core test (place Mine, NYX_IMPORT_BLANK_BUDGET_MS=1 in its e2e environment): files 11, new 6, skipped 2, refused 3. */
const FIXTURE = {
  files: 11, new: 6, skipped: 2, refused: 3,
  hidden: 1, notANote: 1, sameTitle: 1,
  links: { total: 6, found: 4, missing: 1, ambiguous: 1 },
  /** Under the project's own folder: the core joins the folders of a zip's path as the section, the top one included. */
  sections: ['Archive', 'Studio', 'Studio / Firing', 'Studio / Glaze'],
  /** The notes at the zip's top level (Home, Kiln notes) are in a section named just the prefix; the held-back ones are not counted. */
  topLevel: 2,
  /** The three refused files: releasable, the file name itself, and still secret after blanking (the last two answer 422 to a release). */
  releasable: 'Wifi.md', inName: 'Deploy sk-', stillSecret: 'Noisy log.md',
  afterRelease: { new: 7, refused: 2 },
};

const base = (): string => process.env.NYX_BASE_URL ?? '';
const origin = (): string => new URL(base()).origin;
const core = (): string => process.env.NYX_CORE_URL ?? '';
const zipPath = (): string => {
  const p = process.env.NYX_IMPORT_ZIP;
  if (!p) throw new Error('NYX_IMPORT_ZIP is required: the zip made by the core\'s scripts/import-e2e-zip.ts');
  return p;
};
type Playwright = PlaywrightWorkerArgs['playwright'];

async function signInAs(browser: Browser, handle: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: base() });
  const page = await context.newPage();
  await page.goto(`/auth/dev?user=${handle}&return_to=/`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mine');
  await page.waitForLoadState('networkidle');
  return { context, page };
}
/** The core, as the person: the session cookie from their context and the Origin it checks (the edge does not route /api). */
async function coreFor(playwright: Playwright, context: BrowserContext): Promise<APIRequestContext> {
  const cookie = (await context.cookies(base())).find((c) => c.name === cookieName(base()));
  if (!cookie) throw new Error('the signed-in context has no session cookie');
  return playwright.request.newContext({ baseURL: core(), extraHTTPHeaders: { Origin: origin(), Cookie: `${cookie.name}=${cookie.value}` } });
}
async function sendZip(page: Page, zip: string): Promise<string> {
  await page.goto('/import');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Import notes');
  await page.waitForLoadState('networkidle');
  await page.locator('input[type="file"][name="zip"]').setInputFiles(zip);
  await page.getByRole('button', { name: 'Send for checking' }).click();
  await expect(page).toHaveURL(/\/import\/[0-9a-f-]{36}$/);
  return page.url().split('/').pop()!;
}
const cancelOrUndo = async (api: APIRequestContext, id: string): Promise<void> => {
  const run = (await (await api.get(`/api/imports/${id}`)).json()) as { import: { state: string } };
  if (run.import.state === 'previewed') await api.delete(`/api/imports/${id}`);
  else if (run.import.state === 'done') await api.post(`/api/imports/${id}/undo`, { data: {} });
};

test.describe('the import, end to end', () => {
  test('choose, check, release, bring in, undo; the same zip again brings the pages back', async ({ browser, playwright }) => {
    const { context, page } = await signInAs(browser, 'ana');
    const api = await coreFor(playwright, context);
    const ids: string[] = [];
    try {
      const zip = prefixedZip(prefixOf());
      const id = await sendZip(page, zip);
      ids.push(id);
      await expect(page.getByText(`${FIXTURE.new} notes to bring in: ${FIXTURE.new} new.`)).toBeVisible();
      await expect(page.getByText('They will go to Mine.')).toBeVisible();
      const out = page.getByRole('region', { name: 'Not brought in' });
      await expect(out).toContainText(`${FIXTURE.hidden} hidden file (like .obsidian)`);
      await expect(out).toContainText(`${FIXTURE.notANote} not a note`);
      await expect(page.getByText(`${FIXTURE.sameTitle} note has the same title as another note: they all come in.`)).toBeVisible();
      await expect(page.getByRole('region', { name: 'Links' })).toContainText("6 links between notes: 4 work, 1 points to a note that isn't here, 1 could mean more than one note.");
      const sections = page.getByRole('region', { name: 'Sections' });
      for (const name of FIXTURE.sections) await expect(sections).toContainText(`${prefixOf()} / ${name}: 1 note`);
      await expect(sections).toContainText(`${prefixOf()}: ${FIXTURE.topLevel} notes`);

      // held back: each kind is told in words; only the one that can be released has a box
      const held = page.getByRole('region', { name: 'Held back' });
      await expect(held.getByRole('listitem')).toHaveCount(FIXTURE.refused);
      await expect(held.getByRole('listitem').filter({ hasText: FIXTURE.releasable })).toContainText('looks like a password');
      const inName = held.getByRole('listitem').filter({ hasText: FIXTURE.inName });
      await expect(inName).toContainText('The file name itself looks secret. Rename it and import again.');
      await expect(inName.getByRole('checkbox')).toHaveCount(0);
      const still = held.getByRole('listitem').filter({ hasText: FIXTURE.stillSecret });
      await expect(still).toContainText('Still looks secret after blanking. Fix it and import again.');
      await expect(still.getByRole('checkbox')).toHaveCount(0);
      // the core agrees: the other two cannot be released
      const items = (await (await api.get(`/api/imports/${id}/items?action=refused`)).json()) as { items: { path: string }[] };
      // the core's paths carry the project's folder, like every entry of the zip
      const paths = items.items.map((i) => i.path);
      expect(paths).toContain(`${prefixOf()}/${FIXTURE.releasable}`);
      const refused = paths.filter((p) => p !== `${prefixOf()}/${FIXTURE.releasable}`);
      expect(refused).toHaveLength(2);
      for (const p of refused) expect((await api.post(`/api/imports/${id}/release`, { data: { paths: [p] } })).status(), p).toBe(422);

      await held.getByRole('checkbox', { name: FIXTURE.releasable }).check();
      await held.getByRole('button', { name: 'Bring back for checking' }).click();
      await expect(page.getByText('Brought back for checking: 1 file.')).toBeVisible();
      await expect(page.getByText(`${FIXTURE.afterRelease.new} notes to bring in: ${FIXTURE.afterRelease.new} new.`)).toBeVisible();
      await expect(held.getByRole('listitem')).toHaveCount(FIXTURE.afterRelease.refused);

      await page.getByRole('button', { name: `Bring in ${FIXTURE.afterRelease.new} notes` }).click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Notes brought in');
      await expect(page.getByText(`Brought in ${FIXTURE.afterRelease.new} notes: ${FIXTURE.afterRelease.new} new.`)).toBeVisible();

      await page.getByRole('button', { name: 'Undo this import' }).click();
      await page.getByRole('button', { name: 'Undo import' }).click();
      await expect(page.getByRole('status').filter({ hasText: /^Undone: the (\d+ new pages are|new page is) removed\./ })).toBeVisible();

      // the same zip again: the pages the undo put away come back, as new or changed (never "already the same")
      ids.push(await sendZip(page, zip));
      await expect(page.getByText(/^\d+ notes? to bring in: .*(new|changed)/)).toBeVisible();
      await expect(page.getByText('Everything here is already in Nyx.')).toHaveCount(0);
      await page.getByRole('button', { name: 'Cancel import' }).click();
      await expect(page.getByText('Import cancelled.')).toBeVisible();
    } finally {
      for (const id of ids) await cancelOrUndo(api, id);
      await api.dispose();
      await context.close();
    }
  });

  test('a waiting import is found again after a reload, and cancelled from the list', async ({ browser, playwright }) => {
    const { context, page } = await signInAs(browser, 'ana');
    const api = await coreFor(playwright, context);
    let id = '';
    try {
      id = await sendZip(page, prefixedZip(prefixOf()));
      await page.goto('/import');
      await expect(page.getByText(/^An import to Mine is waiting/)).toBeVisible();
      await page.getByRole('button', { name: /^Cancel the import to Mine/ }).click();
      await expect(page.getByText('Import cancelled.')).toBeVisible();
    } finally {
      if (id) await cancelOrUndo(api, id);
      await api.dispose();
      await context.close();
    }
  });
});
