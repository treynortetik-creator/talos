// Tap-to-answer in a real browser (fake mode): the agent asks, the buttons show, one tap sends the owner's reply and the
// buttons go. Phone and desktop widths; axe checks both themes.
import { expect, test } from '@playwright/test'
import { expectAxeClean } from '../cards/e2e.ts'

test.use({ bypassCSP: true, serviceWorkers: 'block' })

test('a tap on Yes sends it as the owner reply and the buttons go', async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/t/general?fake_ready=1')
  await page.getByLabel('Message', { exact: true }).fill('ask me something')
  await page.getByRole('button', { name: 'Send', exact: true }).click()

  const choices = page.getByTestId('msg-choices')
  await expect(choices).toBeVisible()
  await expect(page.getByTestId('msg-agent').getByText('Shall I go on?')).toBeVisible()
  await expect(choices.getByRole('button')).toHaveText(['Yes', 'No', 'Other'])
  for (const b of await choices.getByRole('button').all()) {
    expect((await b.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44)
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await page.screenshot({ path: info.outputPath(`${info.project.name}-choices-before.png`) })
  await expectAxeClean(page)

  await choices.getByRole('button', { name: 'Yes', exact: true }).click()
  const answer = page.getByTestId('msg-owner').filter({ hasText: 'Yes' })
  await expect(answer.getByText('Yes', { exact: true })).toBeVisible()
  // it is a reply to the question: the row quotes it
  await expect(answer.getByTestId('msg-quote')).toHaveText('Shall I go on?')
  await expect(page.getByTestId('msg-choices')).toHaveCount(0)
  await page.screenshot({ path: info.outputPath(`${info.project.name}-choices-after.png`) })
  await expectAxeClean(page)
})
