// A shared link is measured before it is made canonical, and every non-ASCII letter grows to 9 characters when it is.
// The stored frames carry the canonical form, so a link past 2,000 characters made frames no app and no Mac could read.
import { parseFrame } from '@talos-app/protocol'
import { type FakeBridge, t } from '@talos-app/testkit'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { runtimeOf } from '../../src/core/runtime.ts'
import { ORIGIN, startTestRelay, type TestRelay } from '../core/harness.ts'
import { kit } from '../core/helpers.ts'

vi.setConfig({ testTimeout: t(30_000), hookTimeout: t(30_000) })

let relay: TestRelay
let bridge: FakeBridge
let secret = ''

const DEV = 'd_abcdefghijklmnopqrst'

beforeAll(async () => {
  relay = await startTestRelay()
  relay.relay.services.db
    .prepare(
      'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
    )
    .run(DEV, 'phone', '{}', 'b', Date.now())
  bridge = await kit(relay).bridge({ autoReply: false, consume: 'manual', verifyOwner: false }).connect()
  const made = await fetch(`${relay.httpBase}/api/share/tokens`, {
    method: 'POST',
    headers: { 'X-Test-Session': DEV, Origin: ORIGIN, 'X-Talos-CSRF': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'iPhone', scopes: ['text'] }),
  })
  secret = ((await made.json()) as { secret: string }).secret
})
afterAll(async () => {
  await bridge?.close()
  await relay?.stop()
})

/** Shares `body` and returns the material the Mac read, after checking the apps can read their copy of the row too. */
async function share(body: Record<string, string>) {
  const res = await fetch(`${relay.httpBase}/api/share`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  expect(res.status).toBe(202)
  const { share_id } = (await res.json()) as { share_id: string }
  const store = runtimeOf(relay.relay.services).store
  const { frame_id } = store.db
    .prepare("select frame_id from core_events where type = 'message.stored' order by seq desc limit 1")
    .get() as { frame_id: string }
  expect(parseFrame(store.getEventByFrameId(frame_id), { direction: 'relay_to_app' })).toMatchObject({ ok: true })
  const item = await bridge.expectFrame('share.item', (f) => f.share_id === share_id, {
    direction: 'in',
    timeoutMs: 3000,
  })
  return item.message.share_content
}

// Chinese has no spaces, so a post copied with its link is one unbroken "link" of 300 letters.
const POST = `https://example.com/post/${'\u6587\u7ae0'.repeat(150)}`

it('a link that grows past the limit reaches the apps and the Mac as text, with no word lost', async () => {
  expect(await share({ text: POST })).toEqual({ text: POST })
})
