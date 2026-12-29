import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { CONFIG_PROPOSE_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { desktopHandoffPath } from '../src/desktop-handoff.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

// the waits of one test (a card, the owner's tap, a restart) add up past bun's 5 s default
setDefaultTimeout(t(30_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const start = () =>
  startHarness({
    relay: { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] },
    config: (c) => ({ ...c, settings_lock: true }),
  })

test('"Always allow" on the card of a high Mac app switch is refused, and nothing is handed over', async () => {
  h = await start()
  Object.assign(h.bridge.ctx.config, { macApp: () => true })
  const r = await h.bridge.callTool('config_propose', {
    thread_id: 'general',
    reason: 'you asked',
    changes: [{ path: 'auto_update', value: true }],
  })
  const id = /card (c_\S+) pending/.exec(r.content[0]?.text ?? '')?.[1] as string
  const hash = h.bridge.ctx.ledger.get(id)?.payload_hash as string
  const f = await h.app.resolveCard({ id }, 'primary', hash, { always: true })
  const refused = () =>
    h?.relay.frames.some((x) => x.direction === 'from_bridge' && JSON.stringify(x.raw).includes(f.id))
  await waitFor(() => refused() === true, 4000, 'the refusal')
  expect(h.bridge.ctx.ledger.get(id)?.state).toBe('pending')
  expect(h.bridge.ctx.config.config.always_allow ?? []).toEqual([])
  expect(existsSync(desktopHandoffPath(h.bridge.ctx.config.folderRoots.talosHome))).toBe(false)
})
