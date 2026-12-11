// Owner bug reports from the iPhone shell: the keyboard accessory bar / composer layout after a photo is attached, the +
// menu that stayed open, the missing jump-to-latest button, and the header status line that ran into "5 tasks".
// Fake mode (VITE_FAKE=1). The iOS keyboard cannot be raised in a browser, so a test stands in for it the way the shell's
// native resize mode behaves: the layout viewport itself shrinks (helpers/keyboard.ts). Screenshots land in
// test/shell/shots/<project>-*.png.
import { expect, type Locator, type Page, test } from '@playwright/test'
import { keyboard, visible } from '../helpers/keyboard.ts'

// Screenshots are rewritten only on request (TALOS_SHOTS=1), so a plain run leaves tracked files alone.
const shot = (name: string, project: string) =>
  process.env.TALOS_SHOTS ? `test/shell/shots/${project}-${name}.png` : `test-results/shots/${project}-${name}.png`

type Talos = {
  store: { setState: (f: (s: Record<string, unknown>) => Record<string, unknown>) => void }
  uploadMedia: (...a: unknown[]) => Promise<unknown>
}

async function open(page: Page, path = '/t/general') {
  await page.goto(path)
  await page.waitForFunction(() => Boolean((window as unknown as { __talos?: unknown }).__talos))
  if (path.startsWith('/t/')) await expect(page.getByTestId('composer')).toBeVisible()
}

const seed = (page: Page, n: number, from = 0, author: 'agent' | 'owner' = 'agent') =>
  page.evaluate(
    ([count, start, who]) => {
      const t = (window as unknown as { __talos: Talos }).__talos
      const mk = (i: number) => ({
        id: `m_seed_${i}`,
        thread_id: 'general',
        seq: 1000 + i,
        author: who,
        kind: 'text',
        text: `Seeded message number ${i}. ${'It is long enough to wrap on a phone and fill the thread. '.repeat(2)}`,
        format: 'plain',
        attachments: [],
        via: 'app',
        created_at: new Date(Date.now() - (500 - i) * 1000).toISOString(),
      })
      t.store.setState((s) => {
        const msgs = (s.messages as Record<string, unknown[]>) ?? {}
        const cur = start === 0 ? [] : (msgs.general ?? [])
        return {
          messages: {
            ...msgs,
            general: [...cur, ...Array.from({ length: count as number }, (_, k) => mk((start as number) + k))],
          },
        }
      })
    },
    [n, from, author] as const,
  )

const inside = async (loc: Locator, page: Page, label: string) => {
  const b = await loc.boundingBox()
  expect(b, `${label} has a box`).not.toBeNull()
  const v = await visible(page)
  expect(b?.y ?? -1, `${label} top`).toBeGreaterThanOrEqual(v.top - 0.5)
  expect((b?.y ?? 0) + (b?.height ?? 0), `${label} bottom above the keyboard`).toBeLessThanOrEqual(v.bottom + 0.5)
}

/** iPhone Safari (the `iphone` project): + is the picker itself and iOS's own sheet is the one menu (424d419). Elsewhere + opens
 * our menu and a choice opens the picker. Resolves to the file chooser either way. */
async function pick(page: Page, project: string, which: 'photos' | 'files', onMenu?: () => Promise<unknown>) {
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Attach' }).click()
  if (project === 'iphone') {
    await expect(page.getByRole('dialog', { name: 'Attach' })).toHaveCount(0) // no menu of ours over iOS's sheet
  } else {
    await expect(page.getByRole('dialog', { name: 'Attach' })).toBeVisible() // the menu is announced by name
    await onMenu?.()
    await page.getByTestId(`attach-${which}`).click()
  }
  return chooser
}

for (const scheme of ['light'] as const) {
  test.describe(`${scheme}`, () => {
    test.use({ colorScheme: scheme })

    test('1: composer, chips and send button stay above the keyboard after a photo is attached', async ({
      page,
    }, info) => {
      await open(page)
      await seed(page, 30)
      const chooser = await pick(page, info.project.name, 'photos')
      await chooser.setFiles({ name: 'IMG_8114.png', mimeType: 'image/png', buffer: Buffer.from('x') })
      await expect(page.getByText('IMG_8114.png')).toBeVisible()
      const box = page.getByLabel('Message', { exact: true })
      await box.fill(`Order was placed. It's just taking a minute. ${'More words to make the box grow. '.repeat(6)}`)
      await keyboard(page, 336)
      await expect(page.locator('html')).toHaveAttribute('data-kb', 'open')
      await expect(page.getByTestId('composer')).toBeVisible()
      await inside(page.getByTestId('composer'), page, 'composer')
      await inside(box, page, 'message box')
      await inside(page.getByRole('button', { name: 'Send', exact: true }), page, 'send button')
      await inside(page.getByRole('button', { name: 'Attach' }), page, 'attach button')
      await inside(page.getByRole('button', { name: 'Remove IMG_8114.png' }), page, 'chip')
      // the room goes to the box and the thread: there is no tab strip at any width (the thread list is the left menu)
      await expect(page.getByTestId('thread-tabs')).toHaveCount(0)
      await expect.poll(async () => (await page.getByTestId('timeline').boundingBox())?.height ?? 0).toBeGreaterThan(40)
      await page.screenshot({ path: shot(`keyboard-chip-${scheme}`, info.project.name) })
      await keyboard(page, 0)
      await expect(page.locator('html')).not.toHaveAttribute('data-kb', /.*/)
    })

    test('1c: a long message and many chips stay above the keyboard on small and landscape screens', async ({
      page,
    }, info) => {
      test.skip(info.project.name !== 'iphone', 'iOS layout')
      // Each case is a fresh install: a ready chip is stored with the draft and comes back after a reload (#848), so
      // without this the next case would open with the last case's chips still in the box.
      await page.addInitScript(() => {
        for (const k of Object.keys(localStorage)) if (k.startsWith('talos-app:pending:')) localStorage.removeItem(k)
        indexedDB.deleteDatabase('talos-app')
      })
      const cases = [
        { w: 393, h: 659, kb: 336, chips: 10, offline: true },
        { w: 375, h: 553, kb: 260, chips: 1, offline: true },
        { w: 844, h: 390, kb: 200, chips: 5, offline: false },
        { w: 844, h: 390, kb: 200, chips: 10, offline: true },
      ]
      for (const c of cases) {
        await page.setViewportSize({ width: c.w, height: c.h })
        await open(page)
        await seed(page, 30)
        await page.evaluate((off) => {
          if (off)
            (window as unknown as { __talos: Talos }).__talos.store.setState((s) => ({
              presence: { ...(s.presence as object), bridge_online: false },
            }))
        }, c.offline)
        await page.getByTestId('pick-photos').setInputFiles(
          Array.from({ length: c.chips }, (_, i) => ({
            name: `IMG_${i}.png`,
            mimeType: 'image/png',
            buffer: Buffer.from('x'),
          })),
        )
        await expect(page.getByText(`IMG_${c.chips - 1}.png`)).toBeVisible()
        await page
          .getByLabel('Message', { exact: true })
          .fill('Four lines of words.\nsecond line\nthird line\nfourth line\nfifth line')
        await keyboard(page, c.kb)
        await expect(page.locator('html')).toHaveAttribute('data-kb', 'open')
        const label = `${c.w}x${c.h} kb${c.kb} chips${c.chips}`
        await inside(page.getByLabel('Message', { exact: true }), page, `box ${label}`)
        // Four lines at most above the keyboard (app.css): min(6.5rem, 25% of what is visible).
        const boxH = (await page.getByLabel('Message', { exact: true }).boundingBox())?.height ?? 0
        const cap = Math.min(6.5 * 16, 0.25 * c.h - 0.25 * c.kb)
        expect(boxH, `box height ${label}`).toBeLessThanOrEqual(cap + 1)
        await inside(page.getByRole('button', { name: 'Send', exact: true }), page, `send ${label}`)
        // the thread keeps a readable strip (more than its padding) when the screen is portrait
        if (c.h > c.w)
          expect((await page.getByTestId('timeline').boundingBox())?.height ?? 0, `timeline ${label}`).toBeGreaterThan(
            60,
          )
        await keyboard(page, 0)
      }
    })

    test('3: jump to latest appears when scrolled away, counts arrivals, jumps, and works by keyboard', async ({
      page,
    }, info) => {
      await open(page)
      await seed(page, 40)
      const tl = page.getByTestId('timeline')
      const jump = page.getByTestId('jump-to-latest')
      const atBottom = () => tl.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 80)
      await expect.poll(atBottom).toBe(true)
      await expect(jump).toHaveCount(0)

      await tl.evaluate((el) => {
        el.scrollTop = 0
      })
      await expect(jump).toBeVisible()
      await expect(jump).toHaveAccessibleName('Jump to latest message')
      await expect(page.getByTestId('jump-count')).toHaveCount(0)
      await page.screenshot({ path: shot(`jump-${scheme}`, info.project.name) })

      // two messages arrive while scrolled away: counted, and the scroll position is left alone
      await seed(page, 2, 40)
      await expect(page.getByTestId('jump-count')).toHaveText('2')
      await expect(jump).toHaveAccessibleName('Jump to latest, 2 new messages')
      expect(await tl.evaluate((el) => el.scrollTop)).toBeLessThan(5)
      // the owner's own send is not "new"
      await seed(page, 1, 42, 'owner')
      await expect(page.getByTestId('jump-count')).toHaveText('2')

      // keyboard open: the button sits above the composer, inside the visible area
      await keyboard(page, 336)
      await inside(jump, page, 'jump button')
      const jb = await jump.boundingBox()
      const cb = await page.getByTestId('composer').boundingBox()
      expect((jb?.y ?? 0) + (jb?.height ?? 0)).toBeLessThanOrEqual(cb?.y ?? 0)
      await page.screenshot({ path: shot(`jump-keyboard-${scheme}`, info.project.name) })
      await keyboard(page, 0)

      // reachable and operable by keyboard
      await jump.focus()
      await expect(jump).toBeFocused()
      await page.keyboard.press('Enter')
      await expect.poll(atBottom).toBe(true)
      await expect(jump).toHaveCount(0)
      await expect(tl).toBeFocused()

      // a message arriving while at the bottom keeps following (the scroll anchor is intact) and shows no button
      await seed(page, 1, 43)
      await expect.poll(atBottom).toBe(true)
      await expect(jump).toHaveCount(0)
    })
  })
}
