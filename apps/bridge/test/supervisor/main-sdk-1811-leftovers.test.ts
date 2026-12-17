// #1815, the leftovers of #1811: the resume-missing line is chosen by platform, it is said again for a later identical failure,
// and a stopped SDK host does not stay "active" once the owner switches Main to Terminal. Fake SDK and fake pane host.
import { expect, it } from 'bun:test'
import { raiseMainWake } from '../../src/main-wake.ts'
import { MainRuntime } from '../../src/supervisor/main-runtime.ts'
import { NoPaneHost } from '../../src/supervisor/no-pane-host.ts'
import { flush, ID, world } from './config-dir-world.ts'

const MISSING = `Claude Code returned an error result: No conversation found with session ID: ${ID}`

it('R2-1: a host with no tmux names CLAUDE_CONFIG_DIR and tmux, not a Settings app it does not have', async () => {
  const w = world({ initFails: MISSING })
  w.deps.host = new NoPaneHost()
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  await main.attachOrStart(true)
  for (let i = 0; i < 3; i++) {
    await w.advance(main, 6)
    await flush()
  }
  const line = w.lines().find((l) => l.includes('stays stopped')) ?? ''
  expect(line).toContain('CLAUDE_CONFIG_DIR')
  expect(line).toContain('supervisor.json')
  expect(line).toContain('install tmux 3.2 or newer and restart Talos') // the pane host is chosen only at start
  expect(line).not.toContain('Settings')
})

it('the resume-missing line is said again when the same failure comes back after the owner starts Main again', async () => {
  const w = world({ initFails: MISSING })
  w.deps.host = new NoPaneHost()
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  await main.attachOrStart(true)
  for (let i = 0; i < 3; i++) {
    await w.advance(main, 6)
    await flush()
  }
  const said = () => w.lines().filter((l) => l.includes('stays stopped')).length
  expect(said()).toBe(1)
  await main.start()
  for (let i = 0; i < 3; i++) {
    await w.advance(main, 6)
    await flush()
  }
  expect(w.sdk.children).toHaveLength(2)
  expect(said()).toBe(2)
})

it('R2-2: after a failed SDK start, switching Main to Terminal makes the pane the active host', async () => {
  const w = world({ runtime: 'sdk', initFails: MISSING })
  const paneHost = new NoPaneHost() // no pane to fall back to: the SDK host stays stopped, still "active"
  paneHost.clientActivities = async () => [4242] // what only the pane host reports
  w.deps.host = paneHost
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  await main.attachOrStart(true)
  for (let i = 0; i < 3; i++) {
    await w.advance(main, 6)
    await flush()
  }
  expect(main.status().phase).toBe('stopped')
  expect(main.status().stage).toBe('SDK initialization')
  w.cfg.main = { runtime: 'cli' }
  w.save()
  for (let i = 0; i < 3; i++) {
    await w.advance(main, 6)
    await flush()
  }
  expect(main.status().stage).not.toBe('SDK initialization') // the stopped SDK host no longer speaks for Main
  const env = main.launchEnv()?.env.TALOS_APP_MAIN_RUNTIME
  expect(env === undefined || env !== 'sdk').toBe(true)
  expect(await main.clientActivities()).toEqual([4242]) // from the pane host, not the SDK's empty answer
})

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
