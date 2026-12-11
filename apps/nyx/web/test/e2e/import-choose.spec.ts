// The Import screen, step 1 and the upload: where the notes go, what to bring, the checks made on the device (no request), the upload with its progress, a stop, the way back
// to an import that is waiting, and the plain form post with scripts off. The mock core's `imports` flags say what the core does (test/mock/imports.ts).
import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { coreLog, expect, importLog, noSideways, releaseUpload, setNow, setState, tapTo, test, violations } from './helpers.ts';
import { MB, axe, folderInput, folderOfNotes, folderWithBig, lastRunId, lookIs, openChoose, send, zip, zipInput, zipOnDisk } from './import-helpers.ts';

test.beforeEach(() => setState());

const alert = (page: Page) => page.getByRole('alert');
const posted = (page: Page): string[] => {
  const urls: string[] = [];
  page.on('request', (r) => r.method() === 'POST' && urls.push(new URL(r.url()).pathname));
  return urls;
};

test.describe('Choose', () => {
  test('the words, the steps line, one place (no list), and the line on what happens', async ({ page }) => {
    await openChoose(page);
    await expect(page).toHaveTitle('Import notes · Nyx');
    await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
    const steps = page.getByRole('list', { name: 'Import steps' });
    await expect(steps.getByRole('listitem')).toHaveText(['1. Choose', '2. Check', '3. Done']);
    await expect(steps.getByRole('listitem').first()).toHaveAttribute('aria-current', 'step');
    await expect(page.getByText('They go to Mine.')).toBeVisible();
    await expect(page.getByRole('radio')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'What to bring' })).toBeVisible();
    await expect(page.getByText('Choose a zip')).toBeVisible();
    await expect(page.getByText('Nothing is saved until you check what will come in.')).toBeVisible();
    await expect(send(page)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Imports waiting for you' })).toHaveCount(0);
  });

  test('every place the core says, Mine first and chosen; the part sent says which', async ({ page }) => {
    await openChoose(page, 'places=three');
    const radios = page.getByRole('radio');
    await expect(radios).toHaveCount(3);
    await expect(page.getByRole('radio', { name: /^Mine/ })).toBeChecked();
    await expect(page.getByRole('radio', { name: /^Atlas/ })).not.toBeChecked();
    await expect(page.getByRole('radio', { name: /^Example Co/ })).not.toBeChecked();
    await expect(page.getByText('They go to')).toHaveCount(0);
    await page.getByRole('radio', { name: /^Atlas/ }).check();
    await zipInput(page).setInputFiles(zip());
    await send(page).click();
    await expect(page).toHaveURL(/\/import\/[0-9a-f-]{36}$/);
    expect((await importLog()).uploads.at(-1)!.place).toBe('team:7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01');
    await expect(page.getByText('They will go to Atlas.')).toBeVisible();
  });

  test('the company is sent as `company`', async ({ page }) => {
    await openChoose(page, 'places=three');
    await page.getByRole('radio', { name: /^Example Co/ }).check();
    await zipInput(page).setInputFiles(zip());
    await send(page).click();
    await expect(page).toHaveURL(/\/import\/[0-9a-f-]{36}$/);
    expect((await importLog()).uploads.at(-1)!.place).toBe('company');
  });

  test('a core that has no places route yet is Mine alone, with no error', async ({ page }) => {
    await openChoose(page, 'places=missing,list=missing');
    await expect(page.getByText('They go to Mine.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Imports waiting for you' })).toHaveCount(0);
  });

  test('a folder can be chosen where there is a mouse, and never on a phone', async ({ page }, info) => {
    await openChoose(page);
    const folder = page.getByText('Choose a folder');
    if (info.project.name === 'desktop') await expect(folder).toBeVisible();
    else await expect(folder).toBeHidden();
    await expect(page.getByText('Choose a zip')).toBeVisible();
  });

  test('both buttons are 44 high or more', async ({ page }) => {
    await openChoose(page);
    for (const t of ['Choose a zip', 'Send for checking']) expect((await page.getByText(t).first().boundingBox())!.height).toBeGreaterThanOrEqual(44);
  });

  test('axe clean in both looks, no console error, no sideways scroll from 320 up', async ({ page }) => {
    const errors: string[] = [];
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    page.on('pageerror', (e) => errors.push(e.message));
    await openChoose(page, 'places=three,waiting=2');
    for (const look of ['dark', 'light'] as const) {
      await lookIs(page, look);
      expect(await axe(page), look).toEqual([]);
    }
    for (const width of [320, 390, 700, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      expect(await noSideways(page), `${width}`).toBeLessThanOrEqual(0);
    }
    expect(errors).toEqual([]);
  });
});

test.describe('what is refused on the device, with no request', () => {
  test('nothing chosen', async ({ page }) => {
    await openChoose(page);
    const urls = posted(page);
    await send(page).click();
    await expect(alert(page)).toHaveText('Choose a zip or a folder first.');
    expect(urls).toEqual([]);
    expect((await importLog()).uploads).toEqual([]);
  });

  test('a zip over 200 MB', async ({ page }) => {
    await openChoose(page);
    const urls = posted(page);
    await zipInput(page).setInputFiles(folderWithBig(201 * MB) + '/big.md');
    await send(page).click();
    await expect(alert(page)).toHaveText('That is more than 200 MB. Choose fewer notes, or a smaller zip.');
    expect(urls).toEqual([]);
    expect((await importLog()).uploads).toEqual([]);
  });

  test('more than 5,000 files', async ({ page }, info) => {
    test.skip(info.project.name !== 'desktop', 'a phone cannot choose a folder');
    await openChoose(page);
    const urls = posted(page);
    await folderInput(page).setInputFiles(folderOfNotes(5_001));
    await send(page).click();
    await expect(alert(page)).toHaveText('That is more than 5,000 files. Choose a smaller folder, or a zip of fewer notes.');
    expect(urls).toEqual([]);
    expect((await importLog()).uploads).toEqual([]);
  });
});

test.describe('the upload', () => {
  test('a zip goes through the web app to the core as one `zip` part after the place, with the session, the Origin and nothing else, and ends on the check screen', async ({ page }) => {
    await openChoose(page);
    await zipInput(page).setInputFiles(zip());
    await expect(page.getByText('Zip: notes.zip')).toBeVisible();
    await send(page).click();
    await expect(page).toHaveURL(/\/import\/[0-9a-f-]{36}$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Check your notes');
    const u = (await importLog()).uploads;
    expect(u).toHaveLength(1);
    expect(u[0]).toMatchObject({ origin: PUBLIC, cookieNames: ['nyx_dev'], place: 'mine', answered: 201 });
    expect(u[0]!.parts).toEqual([{ name: 'place', filename: null }, { name: 'zip', filename: 'notes.zip' }]);
    expect(u[0]!.contentType).toMatch(/^multipart\/form-data; boundary=/);
    expect(await violations()).toEqual([]);
  });

  test('a folder is many `files` parts, each named by its relative path', async ({ page }, info) => {
    test.skip(info.project.name !== 'desktop', 'a phone cannot choose a folder');
    await openChoose(page);
    await folderInput(page).setInputFiles(folderOfNotes());
    await expect(page.getByText('Folder: Wiki, 3 files')).toBeVisible();
    await send(page).click();
    await expect(page).toHaveURL(/\/import\/[0-9a-f-]{36}$/);
    const parts = (await importLog()).uploads[0]!.parts;
    expect(parts[0]).toEqual({ name: 'place', filename: null });
    expect(parts.slice(1).map((p) => [p.name, p.filename]).sort()).toEqual([['files', 'Wiki/Glaze/Celadon.md'], ['files', 'Wiki/Home.md'], ['files', 'Wiki/Projects/Plan.md']]);
  });

  test('choosing a zip lets go of a folder, and the other way', async ({ page }, info) => {
    test.skip(info.project.name !== 'desktop', 'a phone cannot choose a folder');
    await openChoose(page);
    await folderInput(page).setInputFiles(folderOfNotes());
    await zipInput(page).setInputFiles(zip());
    await expect(page.getByText('Zip: notes.zip')).toBeVisible();
    await expect(page.getByText(/^Folder:/)).toHaveCount(0);
    await folderInput(page).setInputFiles(folderOfNotes());
    await expect(page.getByText('Folder: Wiki, 3 files')).toBeVisible();
    await expect(page.getByText(/^Zip:/)).toHaveCount(0);
  });

  test('progress is a labelled <progress> that has moved but not finished while the core is not reading; Stop ends it and nothing was saved', async ({ page }) => {
    await openChoose(page, 'stall');
    await zipInput(page).setInputFiles(zipOnDisk(60));
    await send(page).click();
    const bar = page.getByRole('progressbar', { name: 'Upload progress' });
    await expect(bar).toBeVisible();
    await expect.poll(async () => Number(await bar.getAttribute('value'))).toBeGreaterThan(0);
    const [value, max] = [Number(await bar.getAttribute('value')), Number(await bar.getAttribute('max'))];
    expect(max).toBeGreaterThan(value);
    await expect(page.getByText(/^Sending… [\d.]+ of 6\d MB$/)).toBeVisible();
    await expect(page.getByText('Checking your notes…')).toHaveCount(0);
    await page.getByRole('button', { name: 'Stop' }).click();
    await expect(alert(page)).toHaveText('Stopped. Nothing was saved.');
    await expect(bar).toHaveCount(0);
    await expect(send(page)).toBeEnabled();
    await releaseUpload();
    expect((await importLog()).runs).toEqual([]);
  });

  test('Stop takes the focus when sending starts; leaving the screen ends the upload, and its end never pulls the person back', async ({ page }) => {
    await openChoose(page, 'stall');
    await zipInput(page).setInputFiles(zipOnDisk(60));
    await send(page).click();
    await expect(page.getByRole('button', { name: 'Stop' })).toBeFocused();
    await tapTo(page, '/settings'); // a move inside the app, as a tap on a link does it (the nav differs on a phone)
    await expect(page).toHaveURL(/\/settings$/);
    await releaseUpload();
    await expect.poll(async () => (await importLog()).uploads.at(-1)?.answered ?? null).toBeNull(); // the core never answered an upload that was cut
    await expect(page).toHaveURL(/\/settings$/);
    expect((await importLog()).runs).toEqual([]);
  });

  test('every byte sent: "Checking your notes…", with the bar no longer a number, until the core answers', async ({ page }) => {
    await openChoose(page, 'hold');
    await zipInput(page).setInputFiles(zip(1));
    await send(page).click();
    const bar = page.getByRole('progressbar', { name: 'Upload progress' });
    await expect(page.getByText('Checking your notes…').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0); // everything is sent: the core may now make a waiting import, so Stop is gone
    await expect(bar).not.toHaveAttribute('value', /.*/);
    await expect(page.getByRole('status').filter({ hasText: 'Checking your notes…' })).toHaveCount(1);
    await releaseUpload();
    await expect(page).toHaveURL(/\/import\/[0-9a-f-]{36}$/);
  });

  test('the screen reader is told at 25% steps, never at every byte', async ({ page }) => {
    await openChoose(page, 'hold');
    await zipInput(page).setInputFiles(zipOnDisk(8));
    await page.evaluate(() => {
      const w = window as unknown as { __said: string[] };
      w.__said = [];
      new MutationObserver(() => {
        const t = document.querySelector('[data-upload-status]')?.textContent?.trim();
        if (t && w.__said.at(-1) !== t) w.__said.push(t);
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await send(page).click();
    await expect(page.getByText('Checking your notes…').first()).toBeVisible();
    const said = await page.evaluate(() => (window as unknown as { __said: string[] }).__said);
    expect(said.length).toBeGreaterThan(0);
    expect(said.length).toBeLessThanOrEqual(5);
    for (const s of said.slice(0, -1)) expect(s).toMatch(/^Sent (25|50|75|100)%$/);
    expect(said.at(-1)).toBe('Checking your notes…');
    await releaseUpload();
  });
});

test.describe('an import that is waiting', () => {
  test('each is a row with where and when, [Review] opens it, [Cancel] cancels it', async ({ page }) => {
    await openChoose(page, 'waiting=2');
    const rows = page.getByRole('region', { name: 'Imports waiting for you' }).getByRole('listitem');
    await expect(rows).toHaveCount(2);
    await expect(page.getByText(/^An import to (Mine|Atlas) is waiting, from [A-Z][a-z]{2}\s\d{1,2}, \d{1,2}:\d{2}\s[AP]M\.$/)).toHaveCount(2);
    await expect(page.getByText(/^An import to Mine is waiting/)).toHaveCount(1);
    await expect(page.getByText(/^An import to Atlas is waiting/)).toHaveCount(1);
    await page.getByRole('button', { name: /^Cancel the import to Atlas/ }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Import cancelled.' })).toBeVisible();
    await expect(rows).toHaveCount(1);
    expect((await importLog()).writes.map((w) => w.do)).toEqual(['cancel']);
    await page.getByRole('link', { name: /^Review the import to Mine/ }).click();
    await expect(page).toHaveURL(/\/import\/[0-9a-f-]{36}$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Check your notes');
  });

  test('a closed tab never strands one: after an upload, a reload of /import lists it, and Review opens it', async ({ page }) => {
    await openChoose(page);
    await zipInput(page).setInputFiles(zip());
    await send(page).click();
    await expect(page).toHaveURL(/\/import\/[0-9a-f-]{36}$/);
    const id = await lastRunId();
    await page.goto('/import');
    await expect(page.getByText(/^An import to Mine is waiting/)).toBeVisible();
    await page.getByRole('link', { name: /^Review the import to Mine/ }).click();
    await expect(page).toHaveURL(new RegExp(`/import/${id}$`));
  });

  test('a list that fails still lets the person import, and says it could not be read', async ({ page }) => {
    await openChoose(page, 'list=fail');
    await expect(page.getByText('Your waiting imports could not be read right now.')).toBeVisible();
    await expect(send(page)).toBeVisible();
  });
});

test.describe('each way the upload can fail, in plain words', () => {
  const LINES: [string, string][] = [
    ['too_large', 'That is too large for Nyx. Choose fewer notes, or a smaller zip.'],
    ['too_many_files', 'That is more than 5,000 files. Choose a smaller folder, or a zip of fewer notes.'],
    ['zip_bomb', 'That zip unpacks to far more than its size says, so Nyx did not open it.'],
    ['bad_zip', "That doesn't look like a zip file, or it is damaged."],
    ['unreadable_upload', "Nyx couldn't read what was sent. Try again, or send a zip instead of a folder."],
    ['upload_stalled', 'The upload stopped partway. Check your connection and try again.'],
    ['upload_too_slow', 'That took too long to send. Try again, or send a smaller zip.'],
    ['too_many_imports', 'You have 5 imports open: finish or cancel one first.'],
    ['too_much_staged', "Another upload of yours is still going. Try again when it's done."],
    ['busy', 'Nyx is busy with other uploads. Try again in a minute.'],
    ['not_yours', "You can't import into that place. Pick another place."],
    ['unsupported', "That isn't something Nyx can read. Choose a zip or a folder."],
    ['server_error', "That didn't work. Nothing was saved. Try again."],
  ];
  for (const [flag, line] of LINES) {
    test(`${flag}`, async ({ page }) => {
      await openChoose(page, `up=${flag}`);
      await zipInput(page).setInputFiles(zip());
      await send(page).click();
      await expect(alert(page)).toContainText(line);
      await expect(page).toHaveURL(/\/import$/);
      await expect(send(page)).toBeEnabled();
      await expect(page.getByText('Zip: notes.zip')).toBeVisible(); // what was chosen stays: a retry needs no new choice
      expect(await axe(page)).toEqual([]);
    });
  }

  test('5 already open when the screen opens: the line is said at once, with the link, and Send is off', async ({ page }) => {
    await openChoose(page, 'waiting=5');
    await expect(page.getByText('You have 5 imports open: finish or cancel one first.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'See the imports waiting' })).toHaveAttribute('href', '#waiting');
    await expect(send(page)).toBeDisabled();
  });

  test('the core says 5 are open: the list is read again first, so the line and the list agree, and the link is there', async ({ page }) => {
    await openChoose(page, 'up=too_many_imports,waiting=2');
    await zipInput(page).setInputFiles(zip());
    await send(page).click();
    await expect(alert(page)).toContainText('You have 5 imports open: finish or cancel one first.');
    await expect(alert(page)).toBeFocused();
    expect((await coreLog()).filter((l) => l.startsWith('GET /api/imports?state=previewed')).length).toBeGreaterThanOrEqual(2);
  });

  test('a core that does not answer for minutes ends in "Nyx took too long to check your notes"', async ({ page }) => {
    await openChoose(page, 'up=check_timeout');
    await zipInput(page).setInputFiles(zip());
    await send(page).click();
    await expect(alert(page)).toHaveText('Nyx took too long to check your notes. Try again.');
  });

  test('5 waiting: the line links to the list', async ({ page }) => {
    await openChoose(page, 'up=too_many_imports,waiting=2');
    await zipInput(page).setInputFiles(zip());
    await send(page).click();
    await expect(alert(page).getByRole('link', { name: 'See the imports waiting' })).toHaveAttribute('href', '#waiting');
  });

  test('a retry after "another upload is still going" is the same screen, and works once it is done', async ({ page }) => {
    await openChoose(page, 'up=too_much_staged');
    await zipInput(page).setInputFiles(zip());
    await send(page).click();
    await expect(alert(page)).toContainText("Another upload of yours is still going. Try again when it's done.");
    await setNow({ imports: '' });
    await send(page).click();
    await expect(page).toHaveURL(/\/import\/[0-9a-f-]{36}$/);
  });

  test('an edge in front of Nyx refusing a small zip with a plain 413 says the server refused it, never "more than 200 MB"', async ({ page }) => {
    // the owner's first real import: a 6 MB zip, an edge still capping at 1 MB, a plain-text 413 that is not Nyx's
    await openChoose(page);
    await page.route('**/import/upload', (r) => r.fulfill({ status: 413, contentType: 'text/plain', body: 'Payload Too Large' }));
    await zipInput(page).setInputFiles(zipOnDisk(6));
    await send(page).click();
    await expect(alert(page)).toHaveText('The server refused a file this size. Try again, or contact your admin.');
    await expect(alert(page)).not.toContainText('200 MB');
  });

  test('a core that answers early and hangs up on a large upload: the person is told (the core\'s answer, or that nothing was saved), never left on a bar that does not move', async ({ page }) => {
    await openChoose(page, 'up=too_large');
    await zipInput(page).setInputFiles(zipOnDisk(30));
    await send(page).click();
    await expect(alert(page)).toContainText(/too large for Nyx|didn't work\. Nothing was saved/);
    await expect(alert(page)).not.toContainText('The connection dropped');
    await expect(page.getByRole('progressbar')).toHaveCount(0);
    await expect(send(page)).toBeEnabled();
  });

  test('the connection dropping is its own line, and nothing was saved', async ({ page }) => {
    await openChoose(page);
    await page.route('**/import/upload', (r) => r.abort('connectionreset'));
    await zipInput(page).setInputFiles(zip());
    await send(page).click();
    await expect(alert(page)).toHaveText('The connection dropped. Nothing was saved. Try again.');
    expect((await importLog()).runs).toEqual([]);
  });

  test('a session that ended leaves for sign-in, not a dead screen', async ({ page }) => {
    await openChoose(page);
    await zipInput(page).setInputFiles(zip());
    await setNow({ imports: '' });
    const { expireSession } = await import('./helpers.ts');
    await expireSession();
    await send(page).click();
    await expect(page).toHaveURL(/\/sign-in/);
  });

  test('a core that was told another origin refuses; the web app only passes the browser\'s own on', async ({ page }) => {
    await openChoose(page, 'up=bad_origin');
    await zipInput(page).setInputFiles(zip());
    await send(page).click();
    await expect(alert(page)).toContainText("That didn't work. Nothing was saved. Try again.");
  });
});

test.describe('scripts off', () => {
  test.use({ javaScriptEnabled: false });

  test('a plain form post to /import/upload ends on the check screen', async ({ page }) => {
    await setState({ imports: '' });
    await page.goto('/import');
    await zipInput(page).setInputFiles(zip());
    await send(page).click();
    await expect(page).toHaveURL(/\/import\/[0-9a-f-]{36}$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Check your notes');
    const u = (await importLog()).uploads[0]!;
    expect(u.parts[0]).toEqual({ name: 'place', filename: null }); // the place comes before the files
    expect(u).toMatchObject({ origin: PUBLIC, place: 'mine', answered: 201 });
  });

  test('a refused one comes back to /import with the line, and the form again', async ({ page }) => {
    await setState({ imports: 'up=bad_zip' });
    await page.goto('/import');
    await zipInput(page).setInputFiles(zip());
    await send(page).click();
    await expect(page).toHaveURL(/\/import\?error=bad_zip$/);
    await expect(alert(page)).toHaveText("That doesn't look like a zip file, or it is damaged.");
    await expect(send(page)).toBeVisible();
  });

  test('with places to pick, the place is chosen with a radio and goes first', async ({ page }) => {
    await setState({ imports: 'places=three' });
    await page.goto('/import');
    await page.getByRole('radio', { name: /^Atlas/ }).check();
    await zipInput(page).setInputFiles(zip());
    await send(page).click();
    await expect(page).toHaveURL(/\/import\/[0-9a-f-]{36}$/);
    expect((await importLog()).uploads[0]!.place).toBe('team:7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01');
  });

  test('cancelling a waiting import is a plain form post too', async ({ page }) => {
    await setState({ imports: 'waiting=1' });
    await page.goto('/import');
    await page.getByRole('button', { name: /^Cancel the import to Mine/ }).click();
    await expect(page.getByText('Import cancelled.')).toBeVisible();
    await expect(page.getByText(/^An import to Mine is waiting/)).toHaveCount(0);
  });
});

test('a POST to /import/upload from another site is 403, and never reaches the core', async ({ page }) => {
  await setState();
  await page.goto('/import');
  const res = await page.request.post('/import/upload', { headers: { origin: 'https://evil.example.com', accept: 'application/json' }, multipart: { place: 'mine', zip: zip() } });
  expect(res.status()).toBe(403);
  expect((await importLog()).uploads).toEqual([]);
});

test('leaving during the check: the import the core then made is waiting when /import is opened again', async ({ page }) => {
  await openChoose(page, 'hold');
  await zipInput(page).setInputFiles(zip(1));
  await send(page).click();
  await expect(page.getByText('Checking your notes…').first()).toBeVisible();
  await tapTo(page, '/settings');
  await expect(page).toHaveURL(/\/settings$/);
  await releaseUpload();
  await expect.poll(async () => (await importLog()).runs.length).toBe(1);
  await page.goto('/import');
  await expect(page.getByText(/^An import to Mine is waiting/)).toBeVisible();
});
