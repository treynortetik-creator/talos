// The Memory view's Nyx read through the real Bridge: the Mac lists nyx-read/1 only once memory.nyx_url is saved, a signed
// `nyx.read` from a (fake) app comes back as `nyx.read_result` for the same request, and the relay's callback reaches the client.
import { afterEach, describe, expect, test } from 'bun:test'
import { NYX_READ_FEATURE, newUlid } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { bridgeFeatures } from '../src/handshake.ts'
import { NyxClient } from '../src/nyx-signin.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const answer = (x: Harness, pick: (r: Record<string, unknown>) => boolean) =>
  waitFor(() => x.app.rec.frames.some((r) => r.direction === 'in' && pick(r.raw)), 5000, 'answer').then(
    () => x.app.rec.frames.find((r) => r.direction === 'in' && pick(r.raw))?.raw as Record<string, unknown>,
  )

/** A client with no network and an empty secret store, so no real keyring or Nyx is touched. */
const offline = (url: string | undefined, callbacks: string[] = []) => {
  const c = new NyxClient({
    nyxUrl: () => url,
    relayUrl: () => 'https://relay.example.com',
    secrets: async () => ({
      backend: 'file_0600',
      strength: 'file',
      get: async () => undefined,
      set: async () => {},
      delete: async () => {},
      has: async () => false,
    }),
    send: () => true,
    fetch: (async () => new Response('', { status: 500 })) as unknown as typeof fetch,
    now: () => Date.now(),
    log: { warn: () => {}, info: () => {} },
  })
  const real = c.onCallback.bind(c)
  c.onCallback = async (cb) => {
    callbacks.push(cb.state)
    return real(cb)
  }
  return c
}

describe('nyx.read through the real Bridge', () => {
  test('saving the address reconnects once so nyx-read/1 is listed, and saving it again changes nothing', async () => {
    h = await startHarness({})
    const x = h
    expect(bridgeFeatures(x.bridge.ctx)).not.toContain(NYX_READ_FEATURE)
    const restarts: unknown[] = []
    const client = x.bridge.client as { restartNow: (o?: unknown) => Promise<void> }
    client.restartNow = async (o) => void restarts.push(o)
    const save = async (url: string, id: string) => {
      const f = await x.app.sign({
        ...mkFrame('config.patch'),
        base_rev: x.bridge.ctx.config.config.rev,
        patch: { memory: { nyx_url: url } },
      })
      x.app.send(f)
      await waitFor(() => x.bridge.ctx.config.config.memory?.nyx_url === url, 5000, id)
    }
    await save('https://nyx.example.com/', 'saved')
    expect(restarts).toEqual([{ keepKey: true }])
    expect(bridgeFeatures(x.bridge.ctx)).toContain(NYX_READ_FEATURE)
    await save('https://nyx2.example.com/', 'changed')
    expect(restarts).toHaveLength(1) // still listed: no reason to reconnect
  })

  test('with no saved address the Mac does not list nyx-read/1 and answers an ask with an error', async () => {
    h = await startHarness({})
    const x = h
    expect(x.bridge.ctx.config.config.memory?.nyx_url).toBeUndefined()
    expect(bridgeFeatures(x.bridge.ctx)).not.toContain(NYX_READ_FEATURE)
    const f = await x.app.sign({ ...mkFrame('nyx.read'), request_id: newUlid(), op: 'status' })
    x.app.send(f)
    const e = await answer(x, (r) => r.type === 'error' && r.ref === f.id)
    expect(e.code).toBe('internal')
  })

  test('with an address it lists nyx-read/1, answers the same request, and hands the relay callback to the client', async () => {
    h = await startHarness({
      config: (c) => ({ ...c, memory: { nyx_url: 'https://nyx.example.com/' } }),
    })
    const x = h
    const seen: string[] = []
    x.bridge.ctx.nyxRead = offline('https://nyx.example.com/', seen)
    expect(bridgeFeatures(x.bridge.ctx)).toContain(NYX_READ_FEATURE)
    const f = await x.app.sign({ ...mkFrame('nyx.read'), request_id: newUlid(), op: 'status' })
    x.app.send(f)
    const r = await answer(x, (raw) => raw.type === 'nyx.read_result' && raw.request_id === f.request_id)
    expect(r.state).toBe('signed_out')
    x.bridge.client?.onNyxCallback?.({ state: 'S'.repeat(43), code: 'c', iss: 'https://nyx.example.com' })
    expect(seen).toEqual(['S'.repeat(43)])
  })
})
