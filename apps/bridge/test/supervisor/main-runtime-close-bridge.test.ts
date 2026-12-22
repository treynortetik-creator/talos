// #2181: MainRuntime.closeBridge closes the bridge the SDK host holds, in the runtime's queue (between a stop and the start after it),
// and only while the SDK is the active host: a pane's Main hosts no bridge to close.
import { expect, it } from 'bun:test'
import type { MainDeps } from '../../src/supervisor/main.ts'
import { MainRuntime } from '../../src/supervisor/main-runtime.ts'

function runtime() {
  const main = new MainRuntime('/home/alex/.talos', {
    config: () => ({ error: 'none' }),
    host: { onExit: () => {} },
  } as unknown as MainDeps)
  const inner = main as unknown as {
    sdk: { bridge: { closeForRestart: () => Promise<void>; retryIfDown: () => void } }
    active: unknown
  }
  const events: string[] = []
  inner.sdk.bridge.closeForRestart = async () => {
    events.push('close')
  }
  inner.sdk.bridge.retryIfDown = () => {
    events.push('retry')
  }
  return { main, inner, events }
}

it('closes the SDK host’s bridge when the SDK is the active host, after the work queued before it', async () => {
  const { main, inner, events } = runtime()
  inner.active = inner.sdk
  const stopped = (main as unknown as { serial: (f: () => Promise<void>) => Promise<void> }).serial(async () => {
    await Promise.resolve()
    events.push('stop')
  })
  await main.closeBridge()
  await main.reviveBridge()
  await stopped
  expect(events).toEqual(['stop', 'close', 'retry'])
})

it('closes nothing while Main runs in a pane', async () => {
  const { main, events } = runtime()
  await main.closeBridge()
  await main.reviveBridge()
  expect(events).toEqual([])
})
