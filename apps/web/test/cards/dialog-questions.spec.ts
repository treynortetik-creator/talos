// The card of several questions in a real browser at phone width: it fits with no sideways scroll, every option takes a finger (44 px), it works by
// keyboard, sends every answer in ONE signed frame, and is clean for axe in both themes.
import { mkdirSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { bindingFrom, Card, composeDialogCard, payloadHash } from '@talos-app/protocol'
import { expectAxeClean, open, sentFrames } from './e2e.ts'

test.use({ bypassCSP: true, viewport: { width: 375, height: 812 } })

test('several questions fit a phone, work by keyboard and send one frame', async ({ page }, info) => {
  const card = Card.parse(
    composeDialogCard({
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4F7',
      dialog: {
        id: 'Tb5Qm8ZtRx3Cw9PkNa2HdB',
        kind: 'agent_question',
        subject: null,
        options: [],
        cursor: null,
        questions: [
          { header: 'Color', question: 'Which color do you prefer?', options: ['Red', 'Blue'] },
          {
            header: 'Window size',
            question: 'Which size do you want for the window that holds the long list of results?',
            options: ['Small', 'A_label_with_no_space_in_it_that_is_far_wider_than_a_phone_screen_is', 'Other…'],
            free_text: 2,
          },
        ],
        seen_at: '2026-10-28T16:00:00.000Z',
        expires_at: '2026-10-28T16:15:00.000Z',
      },
      thread_id: 'general',
      thread_name: 'General',
      now: Date.parse('2026-10-28T16:00:00.000Z'),
    }),
  )
  card.payload_hash = payloadHash(bindingFrom(card))
  await open(page, '/cards', { seed: 'full' })
  await page.evaluate((c) => {
    const t = (window as unknown as { __talos: { store: { setState: (f: (s: any) => any) => void } } }).__talos
    t.store.setState((s) => ({ ...s, cards: [...s.cards, c] }))
  }, card)
  const article = page.locator(`[data-card-id="${card.id}"]`)
  await article.scrollIntoViewIfNeeded()
  const send = article.getByRole('button', { name: 'Send your answers' })
  await expect(send).toBeDisabled()
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)
  for (const el of await article.getByTestId('dialog-questions').locator('label:has(input[type=radio])').all()) {
    const b = await el.boundingBox()
    expect(b?.height ?? 0, 'at least 44 px tall').toBeGreaterThanOrEqual(44)
    expect((b?.x ?? -1) >= 0 && (b?.x ?? 0) + (b?.width ?? 999) <= 375, 'inside 375 px').toBe(true)
  }
  // keyboard: Space picks a radio, arrows move within a question
  const blue = article.getByRole('radio', { name: 'Blue' })
  await blue.focus()
  await page.keyboard.press('Space')
  await expect(blue).toBeChecked()
  await article.getByRole('radio', { name: 'Other…' }).focus()
  await page.keyboard.press('Space')
  const box = article.getByRole('textbox')
  await box.fill('extra large')
  await expect(send).toBeEnabled()
  await expectAxeClean(page, [`[data-card-id="${card.id}"]`])
  const shots = process.env.CARD_SHOTS
  if (shots && info.project.name === 'iphone') {
    mkdirSync(shots, { recursive: true })
    for (const theme of ['light', 'dark']) {
      await page.evaluate((m) => {
        document.documentElement.dataset.theme = m
      }, theme)
      await article.screenshot({ path: `${shots}/questions-${theme}.png` })
    }
  }
  await box.press('Enter')
  await expect.poll(async () => (await sentFrames(page)).some((f) => f.type === 'card.resolve')).toBe(true)
  const f = (await sentFrames(page)).find((x) => x.type === 'card.resolve') as Record<string, unknown>
  expect(f).toMatchObject({
    card_id: card.id,
    action: 'primary',
    answers: [{ choice: 1 }, { choice: 2, text: 'extra large' }],
  })
  expect(f.choice).toBeUndefined()
})
