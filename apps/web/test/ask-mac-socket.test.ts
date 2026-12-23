// @vitest-environment node
// askMacForFile on the real socket client against FakeRelay. It says `sent` from the store's connection and pin, while the
// socket client sends a held ask on its own: for every way a held ask is let go, the two must agree. A `sent` with no frame
// on the wire ends in "Your Mac didn't answer" for a Mac that was never asked.
import { newId } from '@talos-app/protocol'
import { FakeBridge, FakeRelay, mkFrame, sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it } from 'vitest'
import { askMacForFile } from '../src/features/threads/askMac.ts'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage } from '../src/lib/storage.ts'

let relay: FakeRelay
let bridge: FakeBridge
let client: SocketClient
let end: () => void = () => {}
afterEach(async () => {
  end()
  end = () => {}
  client.close()
  await bridge.close()
  await relay.stop()
})

const online = () => waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
const fetches = () => relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'media.fetch')

/** A started client, with a Mac that hears the ask and does not answer by itself; `wait` is for the connection. */
async function start(o: { pinned: boolean; wait: boolean }) {
  relay = await new FakeRelay().start()
  bridge = await new FakeBridge({ relayWs: relay.wsBase, key: relay.bridgeKey }).connect()
  client = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: `${relay.wsBase}/ws`,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => true,
  })
  await client.ensureDevice()
  await client.start({ pinned: o.pinned })
  if (o.wait) await online()
}

function ask() {
  const log: string[] = []
  const media_id = newId('md')
  end = askMacForFile(
    client,
    { media_id, size: 100 },
    { ready: () => log.push('ready'), miss: (why) => log.push(why), sent: () => log.push('sent') },
  )
  return { log, media_id }
}

const pinSaid = async () => {
  const key = await client.deviceKey()
  if (!key) throw new Error('no key')
  relay.sendToApps(mkFrame('device.pinned', { device_id: key.deviceId, ok: true }) as never)
}
const pinSet = async () => client.setPinned(true)

describe('a held ask that is said to be sent is on the wire, once', () => {
  it.each([
    ["the Mac's device.pinned frame", pinSaid],
    ['setPinned (the enroll page)', pinSet],
  ])('unpinned, let go by %s', async (_name, pin) => {
    await start({ pinned: false, wait: true })
    const { log, media_id } = ask()
    await sleep(t(100))
    expect(log).toEqual(['unpinned'])
    expect(fetches()).toHaveLength(0)
    await pin()
    await waitFor(() => log.includes('sent'), 4000, 'sent')
    await waitFor(() => fetches().length === 1, 4000, 'media.fetch on the wire')
    relay.sendToApps(mkFrame('media.ready', { media_id }) as never)
    await waitFor(() => log.includes('ready'), 4000, 'ready')
    expect(log).toEqual(['unpinned', 'sent', 'ready'])
    expect(fetches()).toHaveLength(1)
  })
})
