// Remote Control on the SDK: the owner's typed choice is kept with the chat and made again at every start, and such a chat is not put to sleep.
import { expect, it } from 'bun:test'
import { planPaletteRun } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import { isRemoteOff, REMOTE_WORDS, RemoteControl, saveRemoteOff } from '../../src/sdk-thread/remote-control.ts'
import { testTempDir } from '../temp-dirs.ts'
import { flush, wired } from './rig.ts'

it('only the owner turns it on; it comes back after a crash and a failure, never sleeps, and off is off', async () => {
  const calls: unknown[][] = []
  const sdk = fakeSdkQuery()
  const enableRemoteControl = async (...args: unknown[]) => {
    if (calls.push(args) === 2) throw new Error('offline')
  }
  const queryFn: typeof sdk.queryFn = (p) => Object.assign(sdk.queryFn(p), { enableRemoteControl })
  const { w, clock } = wired({ queryFn }, () => ({ ...FAKE_THREAD, id: 'trip', runtime: 'sdk', idleParkMin: 5 }))
  const pass = async (ms = 0) => {
    clock.advance(ms)
    await w.tick().then(flush)
  }
  const type = async (text: string, owner = true) => (await w.runner.slash('trip', text, { owner })).text
  await w.runner.notify('trip', 'resume')
  expect(await type('/remote-control', false)).toBe(REMOTE_WORDS.ownerOnly)
  expect(await type('/remote-control')).toContain('as talos-trip')
  expect(await type('/remote-control')).toContain('as talos-trip')
  expect(calls).toEqual([[true, 'talos-trip']])
  await pass(60 * 60_000)
  expect(w.runner.stateOf('trip')).toBe('idle')
  sdk.last().exit(1)
  await flush()
  await pass(5_000) // the wait after a crash
  await pass(10_000)
  await w.runner.park('trip', 'owner')
  await pass()
  expect(w.runner.stateOf('trip')).toBe('parked')
  await w.runner.notify('trip', 'resume')
  await w.runner.park('trip', 'cap', new Date(clock.now() + 3_600_000).toISOString()) // the plan's limit
  await pass(3_500_000)
  expect(w.runner.stateOf('trip')).toBe('parked')
  await pass(100_000)
  expect(w.runner.stateOf('trip')).toBe('idle')
  expect(await type('/remote-control off')).toBe(REMOTE_WORDS.off)
  expect(calls.map(([on]) => on)).toEqual([true, true, true, true, true, false]) // typed, after the crash, tried again, after each park, off
  await pass(5 * 60_000)
  expect(w.runner.stateOf('trip')).toBe('parked')
  expect((await w.runner.slash('none', '/remote-control off', { owner: true })).text).toBe(REMOTE_WORDS.offSaved)
  // the app and the bridge take it as a command for a chat on the SDK only
  const pick = { source: 'builtin', name: 'remote-control', args: 'off' }
  const plan = (host: 'sdk' | 'terminal') => planPaletteRun(pick, { host, inventory: undefined, allowedModels: [] })
  expect([plan('sdk').ok, plan('terminal').ok]).toEqual([true, false])
})

it('"off" wins over a connection on its way, a new name ends the old one first, and only the off words turn it off', async () => {
  const calls: unknown[] = []
  let up = () => {}
  const enableRemoteControl = (on: boolean, name?: string) =>
    new Promise<void>((done) => {
      calls.push(name ?? on)
      if (name === 'Slow') up = done
      else done()
    })
  const home = testTempDir('talos-remote-')
  const remote = new RemoteControl({ home: () => home, chat: 'trip', clock: fakeClock(), audit: () => undefined })
  remote.started({ enableRemoteControl } as never)
  const slow = remote.command('Slow')
  await flush()
  expect((await remote.command('off')).text).toBe(REMOTE_WORDS.off)
  up()
  expect((await slow).text).toBe(REMOTE_WORDS.off)
  expect((await remote.command('One')).text).toContain('as One')
  expect((await remote.command('Two')).text).toContain('as Two')
  expect(calls).toEqual(['Slow', false, false, 'One', false, 'Two'])
  expect(['off', ' OFF ', 'off now', 'stop', 'End', 'disable'].filter(isRemoteOff)).toHaveLength(6)
  expect(['', 'office', 'stopwatch', 'stop the press', 'ending', 'My off'].filter(isRemoteOff)).toEqual([])
})

it('a failed "off" is tried until it works and told once; "on" ends the tries, and a saved "off" stands', async () => {
  const [calls, said, clock, home] = [[] as boolean[], [] as string[], fakeClock(), testTempDir('talos-remote-')]
  let [up, offline] = [() => {}, false]
  const enableRemoteControl = (on: boolean) =>
    new Promise<void>((done, fail) => {
      if (calls.push(on) === 1) up = done
      else if (!on && offline) fail(new Error('offline'))
      else done()
    })
  const deps = { home: () => home, chat: 'trip', clock, audit: () => undefined }
  const remote = new RemoteControl({ ...deps, say: (t) => void said.push(t) })
  const pass = async (...waits: number[]) => {
    for (const ms of waits) await Promise.resolve(clock.advance(ms)).then(flush)
  }
  remote.started({ enableRemoteControl } as never)
  void remote.command('')
  await flush()
  expect((await remote.command('off')).text).toBe(REMOTE_WORDS.off)
  offline = true
  up() // it connects after the "off", and the "off" that follows it fails
  await flush()
  await pass(10_000, 60_000)
  expect([calls, said]).toEqual([[true, false, false, false, false], [REMOTE_WORDS.offLater]])
  offline = false
  await pass(5 * 60_000, 60 * 60_000)
  expect([calls.length, said.length]).toEqual([6, 1])
  await remote.command('')
  offline = true
  expect((await remote.command('off')).text).toBe(REMOTE_WORDS.offLater)
  await remote.command('')
  await pass(60 * 60_000)
  expect(calls.slice(6)).toEqual([true, false, true])
  offline = false
  saveRemoteOff(home, 'trip', clock.now()) // the session never got this one
  await pass(10_000)
  expect(calls.slice(9)).toEqual([false])
  expect((await remote.command('', clock.now() - 20_000)).text).toBe(REMOTE_WORDS.off) // an "on" typed before it
  expect(calls).toHaveLength(10)
})
