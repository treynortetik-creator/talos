import { copyFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { enrollDevice, expect, MAIN_NAV, sendText, test } from '../harness/fixtures.ts'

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

test('a new owner pairs this browser and gets a reply in the first chat using plain language', async ({
  stack,
  page,
  context,
}) => {
  // The readiness check on Welcome uses the sandbox's signed-in Claude.
  copyFileSync(new URL('../sandbox/fake-sdk-claude.sh', import.meta.url), join(stack.root, 'claude'))
  copyFileSync(new URL('../sandbox/fake-sdk-claude.ts', import.meta.url), join(stack.root, 'fake-sdk-claude.ts'))
  writeFileSync(join(stack.root, 'CLAUDE.md'), '<!-- talos:placeholder -->')
  await stack.startBridge({
    env: { TALOS_AGENT_DIR: stack.root, TALOS_SANDBOX_ROOT: stack.root, PATH: `${stack.root}:${process.env.PATH}` },
  })

  // Remember the first offending line across redirects, including short-lived pairing screens.
  await page.addInitScript(() => {
    const observer = new MutationObserver(() => {
      const line = document.body?.innerText
        .split('\n')
        .find((s) => /\b(relay|bridge|daemon|socket|token|MCP|CLI)s?\b/i.test(s))
      if (line && !sessionStorage.getItem('first-run-copy')) sessionStorage.setItem('first-run-copy', line)
    })
    observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true })
  })
  await page.goto(stack.origin)
  await page.getByRole('link', { name: 'Set up a new device' }).click()
  await expect(page.getByLabel('Or type the link or code')).toBeVisible()
  await enrollDevice(stack, page, context)
  await expect(page.getByRole('heading', { name: 'Welcome to Talos' })).toBeVisible()
  await page.getByRole('button', { name: 'Start', exact: true }).click()
  await expect(page.getByTestId('thread-screen').getByRole('heading', { level: 1, name: 'Setup' })).toBeVisible()
  await sendText(page, 'Hello from my first chat')
  await expect(page.getByTestId('msg-agent').getByText('ack: Hello from my first chat', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => sessionStorage.getItem('first-run-copy'))).toBeNull()
})
