import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { enrollDevice, expect, MAIN_NAV, test } from '../harness/fixtures.ts'

test('reopening an unfinished first run resumes Welcome', async ({ stack, context, page }, info) => {
  writeFileSync(join(stack.root, 'CLAUDE.md'), '<!-- talos:placeholder -->')
  await stack.startBridge({ env: { TALOS_AGENT_DIR: stack.root } })
  await enrollDevice(stack, page, context)
  const welcome = { name: 'Welcome to Talos' }
  await expect(page.getByRole('heading', welcome)).toBeVisible()
  await page.close()
  const reopened = await context.newPage()
  await reopened.goto(stack.origin)
  await expect(MAIN_NAV(reopened)).toBeVisible()
  await expect(
    reopened.getByRole('region', { name: 'Needs you' }).or(reopened.getByRole('heading', welcome)),
  ).toBeVisible()
  await reopened.screenshot({ path: info.outputPath('reopen.png') })
  await expect(reopened.getByRole('heading', welcome)).toBeVisible()
})
