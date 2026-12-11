// gate-reads: apps/bridge/src/run.ts
import type { BrowserContext } from '@playwright/test'
import { expect, signedIn, test } from '../harness/fixtures.ts'
import type { Stack } from '../harness/stack.ts'

// The Run button, end to end: the real relay, the real bridge (which alone decides whether a tap counts) and the real app.
// The agent is FakeClaude with its automatic replies off, so the only thing that reaches it is what the Mac hands over.

const SCRIPT = 'echo hello from Alex Example\nls -la ~/notes\n'
const POST = `Cleanup for Alex Example:\n\n\`\`\`sh\n${SCRIPT}\`\`\`\n`

const crockford = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
/** A message id whose ULID time is `ms`, the way the agent's own messages are named. */
function messageIdAt(ms: number): string {
  let t = ms
  let time = ''
  for (let i = 0; i < 10; i++) {
    time = crockford[t % 32] + time
    t = Math.floor(t / 32)
  }
  let rand = ''
  for (let i = 0; i < 16; i++) rand += crockford[Math.floor(Math.random() * 32)]
  return `m_${time}${rand}`
}

const opened: BrowserContext[] = []
test.afterEach(async () => {
  await Promise.all(opened.splice(0).map((c) => c.close()))
})

/** The Mac's agent notifications that carry the owner's Run (`run="tap"`). */
const runNotes = (stack: Stack) => stack.claude.notifications.filter((n) => n.meta.run === 'tap')

test('13. Run: a block over seven days old is refused with the plain line and nothing reaches the agent', async ({
  stack,
  page,
  context,
}) => {
  await signedIn(stack, page, context)
  // The Mac reads a block's age from its message id. An agent message carrying an id just over the 7-day limit reaches the
  // app through the relay (the relay stands in for a stale history), and the app offers Run on it like any other. One hour
  // past 7 days pins the limit itself, which sits a day inside the bridge's 8-day memory of blocks already run.
  const oldId = messageIdAt(stack.now() - 7 * 24 * 3600_000 - 3600_000)
  await stack.relay.services.bus.toApps(
    {
      type: 'reply',
      message: {
        id: oldId,
        thread_id: 'general',
        author: 'agent',
        kind: 'text',
        format: 'markdown',
        text: POST,
        attachments: [],
        via: 'app',
        created_at: new Date(stack.now() - 8 * 24 * 3600_000).toISOString(),
      },
    },
    { durable: true },
  )
  const block = page.getByTestId('msg-agent').filter({ hasText: 'Cleanup for Alex Example' })
  await expect(block.getByTestId('run-button')).toBeVisible()
  await block.getByTestId('run-button').click()
  await expect(page.getByText('That script is over a week old. Ask me to post it again.')).toBeVisible()
  expect(runNotes(stack)).toHaveLength(0)
  expect(stack.claude.notifications.filter((n) => n.meta.run !== undefined)).toHaveLength(0)

  // The control: a fresh block from the agent runs, so the refusal above was about the age and nothing else.
  await stack.claude.callTool('reply', { thread_id: 'general', text: POST })
  const fresh = page.getByTestId('msg-agent').filter({ hasText: 'Cleanup for Alex Example' }).last()
  await fresh.getByTestId('run-button').click()
  await stack.claude.waitForNotification((n) => n.meta.run === 'tap')
  expect(runNotes(stack)).toHaveLength(1)
})
