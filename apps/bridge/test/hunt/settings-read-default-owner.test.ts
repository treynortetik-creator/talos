// #2239: until the owner sets a name the config holds the default "You"; settings_read must not hand that to the agent as a name.
import { afterEach, expect, test } from 'bun:test'
import { CONFIG_PROPOSE_FEATURE } from '@talos-app/protocol'
import { type Harness, startHarness } from '../helpers.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

async function ownerLine(display_name: string) {
  h = await startHarness({
    relay: { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] },
    config: (c) => ({ ...c, owner: { display_name } }) as typeof c,
  })
  const r = await h.bridge.callTool('settings_read', {})
  return (r.content[0]?.text ?? '').split('\n').find((l) => l.startsWith('owner.display_name:'))
}

test('the default owner name reads as not set', async () => {
  expect(await ownerLine('You')).toBe('owner.display_name: (not set)')
})

test('a name the owner chose is shown as it is', async () => {
  expect(await ownerLine('Alex Example')).toBe('owner.display_name: "Alex Example"')
})
