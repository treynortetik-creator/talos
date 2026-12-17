import { afterEach, expect, test } from 'bun:test'
import { CONFIG_PROPOSE_FEATURE } from '@talos-app/protocol'
import { type Harness, startHarness } from '../helpers.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

test('settings_read names the stock theme the owner picked in Settings, not "(default)"', async () => {
  h = await startHarness({
    relay: { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] },
    config: (c) => ({ ...c, theme: 'paper' }) as typeof c,
  })
  const r = await h.bridge.callTool('settings_read', {})
  const line = (r.content[0]?.text ?? '').split('\n').find((l) => l.startsWith('theme:'))
  expect(line).toBe('theme: paper')
})
