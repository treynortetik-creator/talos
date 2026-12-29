// #1811 on a Mac (the app runs Main's pane) and on a host with no pane: the folder comes from the app's login environment only, and a
// SDK start that cannot resume the conversation is NOT sent to a pane this process cannot start. Fake SDK, nothing real.
import { expect, it } from 'bun:test'
import { raiseMainWake } from '../../src/main-wake.ts'
import { MainRuntime } from '../../src/supervisor/main-runtime.ts'
import { ID, macOf, world } from './config-dir-world.ts'

const MISSING = `Claude Code returned an error result: No conversation found with session ID: ${ID}`
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

it('a missing conversation stops Mac retries even on a new message', async () => {
  const w = world({ initFails: MISSING })
  w.deps.macSdk = macOf({ HOME: '/nohome/alex' })
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn, undefined, { paneGone: async () => true })
  await main.attachOrStart(true)
  for (let i = 0; i < 3; i++) {
    await w.advance(main, 6)
    await flush()
  }
  expect(w.sdk.children).toHaveLength(1)
  expect(w.pane.launches).toHaveLength(0)
  expect(main.status().phase).toBe('stopped')
  // a new owner message does not start the same failing resume again
  raiseMainWake(w.home)
  for (let i = 0; i < 2; i++) await w.advance(main, 6)
  expect(w.sdk.children).toHaveLength(1)
})
