// The sign-in card at phone width, in fake mode: the link and the code box fit and take a finger, Send signs the code as the
// card's edit in one frame, and the card is clean for axe.
import { expect, test } from '@playwright/test'
import { bindingFrom, Card, composeSignInCard, editedHash } from '@talos-app/protocol'
import { expectAxeClean, open, sentFrames } from './e2e.ts'

test.use({ bypassCSP: true })

const URL_OK = `https://claude.ai/oauth/authorize?code=true&state=${'a'.repeat(300)}`
const CODE = `abcDEF123_-#${'x'.repeat(150)}`

test('the sign-in card fits a phone, takes the code and sends it in one signed frame', async ({ page }) => {
  const now = Date.parse('2026-10-28T16:00:00.000Z')
  const card = Card.parse(
    composeSignInCard({
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4F9',
      prompt: {
        id: 'Qq5Qm8ZtRx3Cw9PkNa2HdB',
        url: URL_OK,
        thread: 'general',
        retry: false,
        expires_at: '2026-10-28T16:15:00.000Z',
      },
      thread_id: 'general',
      thread_name: 'General',
      now,
    }),
  )
  await open(page, '/cards', { seed: 'full' })
  await page.evaluate((c) => {
    const t = (window as unknown as { __talos: { store: { setState: (f: (s: any) => any) => void } } }).__talos
    t.store.setState((s) => ({ ...s, cards: [...s.cards, c] }))
  }, card)
  const article = page.locator(`[data-card-id="${card.id}"]`)
  await article.scrollIntoViewIfNeeded()

  await expect(article.getByRole('heading', { name: 'Claude needs you to sign in on General' })).toBeVisible()
  const link = article.getByRole('link', { name: 'Open the sign-in page' })
  await expect(link).toHaveAttribute('href', URL_OK)
  const box = article.getByRole('textbox', { name: 'Sign-in code' })
  const send = article.getByRole('button', { name: 'Send' })
  await expect(send).toBeDisabled()
  const width = page.viewportSize()?.width ?? 0
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)
  for (const el of [link, box, send]) {
    const b = await el.boundingBox()
    expect(b?.height ?? 0, 'at least 44 px tall').toBeGreaterThanOrEqual(44)
    expect((b?.x ?? -1) >= 0 && (b?.x ?? 0) + (b?.width ?? 9999) <= width, 'inside the screen').toBe(true)
  }
  // 16 px or more, or iOS zooms the page when the box takes focus
  expect(await box.evaluate((e) => Number.parseFloat(getComputedStyle(e).fontSize))).toBeGreaterThanOrEqual(16)
  await expectAxeClean(page, [`[data-card-id="${card.id}"]`])

  await box.fill(`  ${CODE}  `)
  await send.click()
  await expect.poll(async () => (await sentFrames(page)).some((f) => f.type === 'card.resolve')).toBe(true)
  const frames = (await sentFrames(page)).filter((f) => f.type === 'card.resolve') as Array<Record<string, unknown>>
  expect(frames).toHaveLength(1)
  const edited = { fields: [{ key: 'code', value: CODE }] }
  expect(frames[0]).toMatchObject({
    card_id: card.id,
    action: 'primary',
    payload_hash: card.payload_hash,
    edited,
    edited_hash: editedHash(bindingFrom(card), edited),
  })
  expect(typeof frames[0]?.osig).toBe('string')
  await expect(article.getByRole('textbox')).toHaveCount(0)
})
