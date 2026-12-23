// #1815, the leftovers of #1811: the resume-missing line is chosen by platform, it is said again for a later identical failure,
// and a stopped SDK host does not stay "active" once the owner switches Main to Terminal. Fake SDK and fake pane host.
import { expect, it } from 'bun:test'
import { raiseMainWake } from '../../src/main-wake.ts'
import { MainRuntime } from '../../src/supervisor/main-runtime.ts'
import { flush, world } from './config-dir-world.ts'

it('R1-2b: a refused SDK start, a switch to Terminal and a new owner message in one tick: the pane runs and the SDK host is not restarted', async () => {
  const w = world({ runtime: 'sdk', initFails: 'boom' })
  w.cfg.auto_restart = false // the refusal stands: the SDK host stops, and only a new owner message retries it
  w.save()
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  await main.attachOrStart(true)
  await w.advance(main, 6)
  await flush()
  expect(main.status().phase).toBe('stopped')
  expect(w.sdk.children).toHaveLength(1)
  w.cfg.main = { runtime: 'cli' }
  w.save()
  raiseMainWake(w.home) // the owner's message, the same tick as the switch
  await w.advance(main, 6)
  await flush()
  expect(w.sdk.children).toHaveLength(1) // the stopped SDK host was not ticked into a second start
  expect(w.pane.launches).toHaveLength(1)
  expect((main as unknown as { switching: boolean }).switching).toBe(false)
  expect((main as unknown as { active: unknown }).active).not.toBe((main as unknown as { sdk: unknown }).sdk)
  expect(main.launchEnv()?.env.TALOS_APP_MAIN_RUNTIME).not.toBe('sdk')
  await w.advance(main, 6)
  await flush()
  expect(w.sdk.children).toHaveLength(1)
  expect(w.pane.launches).toHaveLength(1)
})
