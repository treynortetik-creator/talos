import { expect, it } from 'bun:test'
import { t } from '@talos-app/testkit'
import { watchForRelay } from '../src/local-only.ts'

const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

it('watchForRelay calls onAdded once when a relay appears, and not before', async () => {
  let url: string | undefined
  let calls = 0
  const w = watchForRelay({ relayUrl: () => url, everyMs: t(10), onAdded: () => calls++, log })
  await wait(t(50))
  expect(calls).toBe(0)
  url = 'https://relay.example.com'
  await wait(t(80))
  expect(calls).toBe(1)
  w.close()
})

it('a closed watch never calls onAdded', async () => {
  let calls = 0
  const w = watchForRelay({ relayUrl: () => 'https://relay.example.com', everyMs: t(10), onAdded: () => calls++, log })
  w.close()
  await wait(t(50))
  expect(calls).toBe(0)
})
