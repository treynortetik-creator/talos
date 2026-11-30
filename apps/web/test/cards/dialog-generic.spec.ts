// The generic menu card in a real browser at phone width: the screen's text keeps its lines, nothing scrolls sideways, every row takes a finger
// (44 px) and works by keyboard, one tap sends one signed frame with that row, and it is clean for axe.
import { mkdirSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { bindingFrom, Card, composeDialogCard, DIALOG_WORDING, payloadHash } from '@talos-app/protocol'
import { expectAxeClean, open, sentFrames } from './e2e.ts'

test.use({ bypassCSP: true, viewport: { width: 375, height: 812 } })

test('an unknown menu fits a phone, works by keyboard and sends one frame', async ({ page }, info) => {
  const card = Card.parse(
    composeDialogCard({
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4F8',
      dialog: {
        id: 'Gm4Zq3LmWt5RcXvNa2KdBe',
        kind: 'generic_select',
        subject:
          'Choose an output format ⏎ How should the report be written when it has far more rows than fit on one page? ⏎ 1. JSON: One object per row',
        options: ['JSON', 'A_label_with_no_space_in_it_that_is_far_wider_than_a_phone_screen_is', 'Cancel'],
        cursor: null,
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
  await expect(article.getByTestId('dialog-subject')).toContainText('Choose an output format')
  // a menu with no judgement is high risk: its warning line is on the card (and in the axe check below)
  expect(card.risk).toBe('high')
  await expect(article.getByTestId('dialog-warning')).toContainText(DIALOG_WORDING.menuWarning.unknown)
  expect(await article.getByTestId('dialog-subject').innerText()).toContain('format\nHow should')
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)
  const buttons = article.getByTestId('dialog-buttons').getByRole('button')
  await expect(buttons).toHaveCount(3)
  for (const el of await buttons.all()) {
    const b = await el.boundingBox()
    expect(b?.height ?? 0, 'at least 44 px tall').toBeGreaterThanOrEqual(44)
    expect((b?.x ?? -1) >= 0 && (b?.x ?? 0) + (b?.width ?? 999) <= 375, 'inside 375 px').toBe(true)
  }
  await expectAxeClean(page, [`[data-card-id="${card.id}"]`])
  const shots = process.env.CARD_SHOTS
  if (shots && info.project.name === 'iphone') {
    mkdirSync(shots, { recursive: true })
    for (const theme of ['light', 'dark']) {
      await page.evaluate((m) => {
        document.documentElement.dataset.theme = m
      }, theme)
      await article.screenshot({ path: `${shots}/generic-menu-${theme}.png` })
    }
  }
  await buttons.nth(2).focus()
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await sentFrames(page)).some((f) => f.type === 'card.resolve')).toBe(true)
  const frames = (await sentFrames(page)).filter((f) => f.type === 'card.resolve') as Record<string, unknown>[]
  expect(frames).toHaveLength(1)
  expect(frames[0]).toMatchObject({ card_id: card.id, action: 'primary', choice: 2 })
  expect(frames[0]?.text).toBeUndefined()
})
