// gate-reads: apps/bridge/src/tools/handoff.ts apps/bridge/src/router/router.ts apps/web/src/features/threads/MessageView.tsx apps/web/src/features/threads/overview/SettingsTab.tsx
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, openThread, signedIn, test } from '../harness/fixtures.ts'

test('link threads in Settings and follow the task from either thread', async ({ stack, page, context }, info) => {
  const path = join(stack.home, 'config.json')
  const config = JSON.parse(readFileSync(path, 'utf8'))
  config.threads.push({
    id: 'daily',
    name: 'Daily',
    kind: 'fixed',
    order: 10,
    created_at: new Date().toISOString(),
  })
  writeFileSync(path, JSON.stringify(config))
  await signedIn(stack, page, context)

  await page.getByTestId('thread-settings-trigger').click()
  await page.getByTestId('thread-settings-open').click()
  await page.getByRole('tab', { name: 'Settings' }).click()
  const picker = page.getByRole('combobox', { name: 'Pass tasks to' })
  await expect(picker).toHaveValue('')
  await picker.selectOption('daily')
  await expect(picker).toHaveValue('daily')
  await picker.locator('..').screenshot({ path: info.outputPath('linked-thread-setting.png') })

  await openThread(page, 'General')
  const task = { thread_id: 'general', to_thread_id: 'daily', type: 'TASK', text: 'Check tomorrow’s train times.' }
  const sent = await stack.claude.callTool('handoff', task)
  expect(sent.isError, sent.content[0]?.text).toBeFalsy()
  const from = page.getByRole('link', { name: /Task sent to Daily/ })
  await expect(from).toHaveCount(1)
  await from.screenshot({ path: info.outputPath('linked-thread-sent.png') })
  await from.click()
  const received = page.getByRole('link', { name: /Task from General/ })
  await expect(received).toHaveCount(1)
  await expect(page).toHaveURL(/\/t\/daily$/)
  await received.screenshot({ path: info.outputPath('linked-thread-received.png') })
  await received.click()
  await expect(page).toHaveURL(/\/t\/general$/)

  await page.getByTestId('thread-settings-trigger').click()
  await page.getByTestId('thread-settings-open').click()
  await page.getByRole('tab', { name: 'Settings' }).click()
  await picker.selectOption('')
  await expect(picker).toHaveValue('')
  expect((await stack.claude.callTool('handoff', task)).isError).toBe(true)
})
