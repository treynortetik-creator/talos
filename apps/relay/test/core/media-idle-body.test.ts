// A phone upload to /api/media waits 30 s for the relay (apps/web composerStore UPLOAD_STALL_MS), so the relay's idle cut-off
// for the body must be longer than that: a slow link that stalls for 20 s is not an error, a silence over 45 s still is.
import { fakeClock, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'

vi.setConfig({ testTimeout: t(20_000) })

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

const SESSION = { 'X-Test-Session': 'none', Origin: 'https://relay.example.com', 'X-Talos-CSRF': '1' }
const real = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Starts an upload whose body the test feeds by hand; `send` adds a chunk, `end` closes it. */
function slowUpload(r: TestRelay) {
  let ctl!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      ctl = c
    },
  })
  const res = fetch(`${r.httpBase}/api/media`, {
    method: 'POST',
    body,
    duplex: 'half',
    headers: { ...SESSION, 'content-type': 'text/plain' },
  } as RequestInit)
  return {
    res,
    send: (s: string) => ctl.enqueue(new TextEncoder().encode(s)),
    end: () => ctl.close(),
  }
}

describe('the upload idle cut-off is longer than the phone waits', () => {
  it('a 20 s gap between two parts of a body is not cut', async () => {
    const c = fakeClock(new Date().toISOString())
    relay = await startTestRelay({ clock: c })
    const up = slowUpload(relay)
    up.send('first part ')
    await real(150)
    c.advance(20_000)
    await real(50)
    up.send('second part')
    up.end()
    expect((await up.res).status).toBe(200)
  })

  it('a silence of more than 45 s still gets 408', async () => {
    const c = fakeClock(new Date().toISOString())
    relay = await startTestRelay({ clock: c })
    const up = slowUpload(relay)
    up.send('first part ')
    await real(150)
    c.advance(46_000)
    expect((await up.res).status).toBe(408)
  })
})
