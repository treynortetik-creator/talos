import { expect, type Page, test } from '@playwright/test'

test.use({ serviceWorkers: 'block' })

const geometry = async (page: Page) => {
  const box = await page.getByLabel('Message', { exact: true }).boundingBox()
  const row = await page.getByTestId('composer-row').boundingBox()
  const plus = await page.getByRole('button', { name: 'Attach' }).boundingBox()
  if (!box || !row || !plus) throw new Error('composer not drawn')
  return { box, row, plus }
}

for (const [name, size] of [
  ['a phone', { width: 393, height: 852 }],
  ['a wide column', { width: 1440, height: 900 }],
  ['a narrow desktop column', { width: 800, height: 800 }],
] as const) {
  test(`${name}: the field and one action row share a centered card`, async ({ page }) => {
    await page.setViewportSize(size)
    await page.goto('/t/general')
    const field = page.getByLabel('Message', { exact: true })
    await field.fill('Can you look at the deploy log?')
    const { box, row, plus } = await geometry(page)
    const send = await page.getByRole('button', { name: 'Send', exact: true }).boundingBox()
    const card = await page.getByTestId('composer-row').locator('..').boundingBox()
    const thread = await page.getByTestId('thread-screen').boundingBox()
    if (!send || !card || !thread) throw new Error('chat not drawn')

    expect(box.width).toBeCloseTo(row.width, 0)
    expect(row.y).toBeGreaterThanOrEqual(box.y + box.height)
    expect(plus.y).toBeCloseTo(send.y, 0)
    expect(plus.x).toBeCloseTo(row.x, 0)
    expect(send.x + send.width).toBeCloseTo(row.x + row.width, 0)
    expect(card.y + card.height).toBeGreaterThan(send.y + send.height)
    expect(card.width).toBeLessThanOrEqual(760)
    expect(card.x + card.width / 2).toBeCloseTo(thread.x + thread.width / 2, 0)

    await field.fill(Array.from({ length: 10 }, (_, i) => `Draft line ${i + 1}`).join('\n'))
    const draft = await field.evaluate((el) => {
      const style = getComputedStyle(el)
      const padding = Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom)
      return {
        height: el.clientHeight,
        cap: Number.parseFloat(style.lineHeight) * 6 + padding,
        scrollHeight: el.scrollHeight,
      }
    })
    expect(draft.height).toBeGreaterThan(box.height)
    expect(Math.abs(draft.height - draft.cap)).toBeLessThanOrEqual(1)
    expect(draft.scrollHeight).toBeGreaterThan(draft.height)
  })
}

test('on a phone, the field keeps a 44 px target when the draft is empty', async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 })
  await page.goto('/t/general')
  const field = page.getByLabel('Message', { exact: true })
  await expect(field).toBeVisible()
  const box = await field.boundingBox()
  expect(box?.height).toBeGreaterThanOrEqual(44)
})

test('on a phone, tapping card padding or the gap between buttons focuses the draft', async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 })
  await page.goto('/t/general')
  const field = page.getByLabel('Message', { exact: true })
  const row = page.getByTestId('composer-row')
  const card = row.locator('..')
  const tap = async (target: typeof row, x: number, y: number) => {
    const position = { x, y }
    if (await page.evaluate(() => matchMedia('(pointer: coarse)').matches)) await target.tap({ position })
    else await target.click({ position })
  }
  const actions = await row.boundingBox()
  if (!actions) throw new Error('composer not drawn')
  await expect(field).not.toBeFocused()
  await tap(card, 4, 4)
  await expect(field).toBeFocused()
  await field.blur()
  await tap(row, actions.width / 2, actions.height / 2)
  await expect(field).toBeFocused()
  await field.blur()
  await page.getByRole('button', { name: 'Send', exact: true }).click({ force: true })
  await expect(field).not.toBeFocused()
})

test('tapping an attachment thumbnail leaves the draft unfocused on iPhone', async ({ page }, info) => {
  test.skip(info.project.name !== 'iphone', 'touch focus on iPhone')
  await page.goto('/t/general')
  await page.getByTestId('pick-files').setInputFiles({
    name: 'sample.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==',
      'base64',
    ),
  })
  const field = page.getByRole('textbox', { name: 'Message', exact: true })
  await expect(field).not.toBeFocused()
  await page.getByTestId('chip-thumb').tap()
  await expect(field).not.toBeFocused()
})

// Send is always on screen in its place (the owner, 2026-11-20: "there's no button to hit Send"). With nothing to send it is
// drawn dimmed and does nothing; typing turns it on where it already is, so the row keeps its height on a phone and the box
// keeps its width on a computer.
for (const [name, size] of [
  ['a phone', { width: 390, height: 844 }],
  ['a wide column', { width: 1280, height: 800 }],
] as const) {
  test(`${name}: the empty box shows Send dimmed, it sends nothing, and typing turns it on with nothing moving`, async ({
    page,
  }) => {
    await page.setViewportSize(size)
    await page.goto('/t/general')
    const field = page.getByLabel('Message', { exact: true })
    await expect(field).toBeVisible()
    const send = page.getByRole('button', { name: 'Send', exact: true })
    await expect(send).toBeVisible()
    await expect(send).toHaveAttribute('aria-disabled', 'true')
    const empty = await geometry(page)
    const emptySend = await send.boundingBox()
    expect(empty.row.height, 'a row as high as its buttons').toBeGreaterThanOrEqual(empty.plus.height - 1)
    const before = await page.getByTestId('msg-owner').count()
    await send.click({ force: true }) // a real tap on the dimmed button: it lands, and does nothing
    await field.focus()
    await field.press('Enter')
    await page.waitForTimeout(300)
    expect(await page.getByTestId('msg-owner').count(), 'an empty Send sends nothing').toBe(before)
    await field.fill('x')
    await expect(send).not.toHaveAttribute('aria-disabled', 'true')
    const typed = await geometry(page)
    const typedSend = await send.boundingBox()
    expect(Math.abs(typed.row.height - empty.row.height), 'the row keeps its height').toBeLessThan(1)
    expect(Math.abs(typed.box.width - empty.box.width), 'the box keeps its width').toBeLessThan(1)
    expect(Math.abs(typed.plus.y - empty.plus.y), 'plus does not move').toBeLessThan(1)
    expect(typedSend && emptySend && Math.abs(typedSend.x - emptySend.x) < 1, 'Send does not move').toBe(true)
  })
}
