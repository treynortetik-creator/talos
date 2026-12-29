// With the extra lock on, a permission card for a path edit (Edit, Write, MultiEdit, NotebookEdit) offers Allow once only:
// a session or Always rule for a path would make that path a sandbox write root. Lock off: unchanged.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { sessionRulesHash } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { type Harness, startHarness } from './helpers.ts'

setDefaultTimeout(t(30_000))

const SUGGEST = { rules: [{ tool: 'Edit', content: '/home/alex/**' }] }
const HASH = sessionRulesHash(SUGGEST.rules)

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

test('an edit under the extra lock cannot grant session access', async () => {
  h = await startHarness({ config: (c) => ({ ...c, permission_relay: true, os_sandbox: true }) })
  h.bridge.ctx.permission.setClientVersion(() => '2.1.312')
  const decision = h.bridge.ctx.permission.onHookRequest(
    {
      tool_name: 'Edit',
      tool_input: { file_path: '/home/alex/x.txt', old_string: 'a', new_string: 'b' },
      suggest: SUGGEST,
    },
    new AbortController().signal,
  )
  const { card } = await h.relay.expectFrame('card.create', (f) => f.card.kind === 'permission', {
    direction: 'from_bridge',
  })
  expect(card.session_allow).toBeUndefined()
  await h.app.resolveCard(card, 'primary', card.payload_hash, { session: true, session_hash: HASH })
  expect(await decision).toEqual({ decision: 'allow', reason: 'owner' })
})
