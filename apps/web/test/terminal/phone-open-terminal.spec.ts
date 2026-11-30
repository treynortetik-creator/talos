// The owner's way to a shell on his Mac from the phone (iphone and pixel projects): the menu's Terminal entry, the shell card, typing,
// the Mac's answer on screen, and Close. The Mac is the fake client's made-up shell (src/lib/fakeTerm.ts): what it is sent is kept as
// `typed`, and what it says is written with `say`. The real Mac app is another build (its half of the contract is the Swift side's).
// A screenshot of each step goes to the test's output folder, for a person to look at.
import { expect, type Page, test } from '@playwright/test'
import { openPhoneMenu } from '../helpers/phone.ts'

const fakeTerm = (page: Page, method: string, ...args: unknown[]) =>
  page.evaluate(
    ([m, a]) =>
      (window as unknown as { __talos: { fakeTerm: Record<string, (...x: unknown[]) => unknown> } }).__talos.fakeTerm[
        m as string
      ]?.(...(a as unknown[])),
    [method, args] as const,
  )
const typed = (page: Page) =>
  page.evaluate(() => (window as unknown as { __talos: { fakeTerm: { typed: string } } }).__talos.fakeTerm.typed)
const sent = (page: Page, type: string) =>
  page.evaluate(
    (t) =>
      (
        (window as unknown as { __talos: { fakeTerm: { sent: Array<{ type: string }> } } }).__talos.fakeTerm.sent ?? []
      ).filter((f) => f.type === t).length,
    type,
  )

test('from the phone menu to a shell on the Mac: Terminal, Open shell, type, see the answer, Close', async ({
  page,
  hasTouch,
}, info) => {
  test.skip(!hasTouch, 'the phone menu is the phone way in; a computer has Terminal in its sidebar')
  const shot = (name: string) => page.screenshot({ path: info.outputPath(`${name}.png`) })
  await page.goto('/t/general')
  await expect.poll(() => page.evaluate(() => Boolean((window as unknown as { __talos?: unknown }).__talos))).toBe(true)

  // the menu has Terminal (the Mac lists the remote terminal), and it opens the Terminal screen's cards
  await openPhoneMenu(page)
  const entry = page.getByTestId('menu-terminal')
  await expect(entry).toBeVisible()
  await shot('1-menu')
  await entry.click()
  await expect(page).toHaveURL(/\/terminal$/)
  await expect(page.getByTestId('phone-menu')).toBeHidden() // the menu closes on the tap, the cards are uncovered
  await expect(page.getByTestId('terminal-card-shell')).toBeVisible()
  await shot('2-cards')

  // one tap on the shell card opens it: the red bar and the whole screen for the terminal
  await page.getByTestId('terminal-open-shell').click()
  await expect(page.getByTestId('remote-terminal')).toHaveAttribute('data-tier', 'shell')
  await expect(page.getByRole('heading', { name: 'Shell on your Mac' })).toBeVisible()
  await shot('3-shell')

  // the owner types a command; the Mac receives it, and its answer shows in the terminal
  // a tap on the terminal raises the keyboard, which types straight in
  await page.getByTestId('terminal-box').tap()
  await expect(page.getByTestId('key-strip')).toBeVisible()
  await page.keyboard.type('echo hello from the phone')
  await page.keyboard.press('Enter')
  await expect.poll(() => typed(page)).toBe('echo hello from the phone\r')
  await fakeTerm(page, 'say', '\r\nhello from the phone\r\n$ ')
  await expect(page.locator('.xterm-rows')).toContainText('hello from the phone')
  await shot('4-answer')

  // Close ends it: one close goes out and the cards are back
  await page.getByTestId('terminal-close').click()
  await expect(page.getByTestId('terminal-card-shell')).toBeVisible()
  await expect.poll(() => sent(page, 'term.close')).toBe(1)
  await shot('5-closed')
})

test('a Mac that does not list the remote terminal: no Terminal in the phone menu', async ({ page, hasTouch }) => {
  test.skip(!hasTouch, 'the phone menu')
  await page.goto('/t/general')
  await expect.poll(() => page.evaluate(() => Boolean((window as unknown as { __talos?: unknown }).__talos))).toBe(true)
  await page.evaluate(() => {
    type S = { presence: { features?: string[] } }
    const t = (window as unknown as { __talos: { store: { setState: (f: (s: S) => S) => void } } }).__talos
    t.store.setState((s) => ({
      ...s,
      presence: { ...s.presence, features: (s.presence.features ?? []).filter((f) => f !== 'term-view/1') },
    }))
  })
  await openPhoneMenu(page)
  await expect(page.getByTestId('phone-menu').getByRole('link', { name: 'Settings' })).toBeVisible()
  await expect(page.getByTestId('menu-terminal')).toHaveCount(0)
})

test("a message's Open terminal on the phone: it brings the owner to the cards, and opens nothing by itself", async ({
  page,
  hasTouch,
}) => {
  test.skip(!hasTouch, 'the phone')
  await page.goto('/t/general')
  await expect.poll(() => page.evaluate(() => Boolean((window as unknown as { __talos?: unknown }).__talos))).toBe(true)
  // the bridge's quiet-thread notice, as it arrives: a system row with the action
  await page.evaluate(() => {
    type S = { messages: Record<string, unknown[]> }
    const t = (window as unknown as { __talos: { store: { setState: (f: (s: S) => S) => void } } }).__talos
    const row = {
      id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
      thread_id: 'general',
      seq: 9000,
      author: 'system',
      kind: 'text',
      text: "Main has been quiet for 5 minutes and isn't doing anything. Open its terminal to see what's going on.",
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: new Date().toISOString(),
      actions: [{ kind: 'open_terminal', thread: 'main' }],
    }
    t.store.setState((s) => ({ ...s, messages: { ...s.messages, general: [...(s.messages.general ?? []), row] } }))
  })
  const button = page.getByTestId('msg-action-open-terminal')
  await expect(button).toBeVisible()
  await button.click()
  await expect(page).toHaveURL(/\/terminal$/)
  await expect(page.getByTestId('terminal-card-shell')).toBeVisible()
  await expect(page.getByTestId('remote-terminal')).toHaveCount(0) // nothing is open until he taps a card
  expect(await sent(page, 'term.open')).toBe(0)
})
