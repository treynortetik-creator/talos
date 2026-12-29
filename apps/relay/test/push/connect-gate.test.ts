import { fakeClock } from '@talos-app/testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { type ApnsSender, createApnsSender } from '../../src/core/push-apns.ts'
import type { Logger } from '../../src/services.ts'
import { startFakeApns, testKey } from '../helpers/fake-apns.ts'

vi.setConfig({ testTimeout: 30_000 })

const hold = vi.hoisted(() => ({
  on: false,
  waiting: [] as Array<() => void>,
}))
vi.mock('node:http2', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:http2')>()
  const net = await import('node:net')
  const patched = {
    ...real,
    connect: (authority: string | URL, ...rest: unknown[]) => {
      if (!hold.on) return (real.connect as (...a: unknown[]) => unknown)(authority, ...rest)
      const u = new URL(String(authority))
      return real.connect(authority, {
        createConnection: () =>
          net.connect({
            host: 'slow.test',
            port: Number(u.port),
            lookup: ((_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) => {
              hold.waiting.push(() =>
                o.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4),
              )
            }) as never,
          }),
      })
    },
  }
  return { ...patched, default: patched }
})
const key = testKey()
const silent = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return this
  },
} as Logger
const payload = {
  web_push: 8030,
  notification: { title: 'Talos', body: 'New reply in a thread', navigate: '/', silent: false },
  talos: { v: 1, kind: 'reply' },
} as const
const dev = { token: 'a'.repeat(64), env: 'sandbox' } as const
const cleanups: Array<() => unknown> = []
const releaseAll = () => {
  for (const r of hold.waiting.splice(0)) r()
}
afterEach(async () => {
  hold.on = false
  releaseAll()

  for (const c of cleanups.splice(0).reverse()) await c()
})

async function setup() {
  const fake = await startFakeApns(key.publicKey)
  cleanups.push(() => fake.close())
  const sender = createApnsSender({
    collapseKey: 'relay-one',
    config: { keyId: 'KEYID12345', teamId: 'TEAMID1234', keyP8: key.p8, bundleId: 'com.example.talos' },
    clock: fakeClock(),
    log: silent,
    authority: () => fake.url,
  }) as ApnsSender
  cleanups.push(() => sender.close())
  return { fake, sender }
}
it('a revoke during the connect wait of a new connection sends nothing', async () => {
  const { fake, sender } = await setup()
  hold.on = true
  let trusted = true
  const p = sender.send(dev, payload, {
    gate: () => {
      return trusted ? 'seal' : 'none'
    },
  })
  await vi.waitFor(() => expect(hold.waiting.length).toBe(1)) // the connection is still being set up
  trusted = false // the revoke lands during the connect wait
  releaseAll()
  const r = await p
  expect(r.skipped).toBe(true)
  expect(r.ok).toBe(false)
  expect(fake.requests).toHaveLength(0)
})
