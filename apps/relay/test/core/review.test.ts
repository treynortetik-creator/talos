import { fakeClock } from '@talos-app/testkit'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { startTestRelay, type TestRelay } from './harness.ts'

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

describe('limits before bridge authentication', () => {
  // On the relay's own clock, never a 10 s real wait (that flaked under load): the deadline is armed when the challenge
  // goes out, nothing closes 1 ms before it, and the close at the deadline is 4408.
  it('a bridge that never answers the challenge is closed 4408 after 10 s', async () => {
    const clock = fakeClock()
    relay = await startTestRelay({ clock })
    const ws = new WebSocket(`${relay.wsBase}/bridge`)
    let closed: number | undefined
    const close = new Promise<number>((resolve) =>
      ws.on('close', (c) => {
        closed = c
        resolve(c)
      }),
    )
    await new Promise<void>((resolve) =>
      ws.on('message', (d) => JSON.parse(d.toString()).type === 'challenge' && resolve()),
    )
    // The timer runs inside advance(), so a close it sends is on the wire before this ping: a pong means still open.
    const roundTrip = () =>
      Promise.race([
        close.then((c) => `closed ${c}`),
        new Promise<string>((resolve) => {
          ws.once('pong', () => resolve('open'))
          ws.ping()
        }),
      ])
    clock.advance(10_000 - 1)
    expect(await roundTrip()).toBe('open')
    expect(closed).toBeUndefined()
    clock.advance(1)
    expect(await roundTrip()).toBe('closed 4408')
  })
})
