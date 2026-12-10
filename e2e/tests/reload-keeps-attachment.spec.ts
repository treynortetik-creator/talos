import { expect, signedIn, test } from '../harness/fixtures.ts'

test('reload restores a caption and its ready attachment', async ({ stack, page, context }) => {
  await signedIn(stack, page, context)
  const message = page.getByLabel('Message', { exact: true })
  const chip = page.getByTestId('composer').getByTestId('chip')
  await message.fill('Please review the attached notes')
  await page.getByTestId('pick-files').setInputFiles({
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('meeting notes'),
  })
  await expect(chip).toHaveAttribute('data-state', 'ready')
  await page.reload()
  await expect(message).toHaveValue('Please review the attached notes')
  await expect(chip).toContainText('notes.txt')
})
