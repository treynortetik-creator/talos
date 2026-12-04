// Closing the fake worlds leaves no listener and no seam address behind for the next test.
import { expect, test } from 'bun:test'
import { railwayTestSeam } from '../../src/relay/railway.ts'
import { releaseFeedTestSeam } from '../../src/release-feed.ts'
import { closeWorlds, useWorldCleanup, world } from './helpers.ts'

useWorldCleanup()

const ask = (u: string) => fetch(u, { method: 'POST', body: '{}' }).catch(() => undefined)

test('closing the worlds refuses new connections to every fake and clears both seams', async () => {
  const w = world()
  const urls = [w.railway.url, w.relay.url, w.feed.url]
  expect(railwayTestSeam.url).toBe(w.railway.url)
  releaseFeedTestSeam.timeoutMs = 60_000
  for (const u of urls) expect((await ask(u))?.status).toBeDefined()
  await closeWorlds()
  for (const u of urls) expect(await ask(u)).toBeUndefined()
  expect(railwayTestSeam.url).toBeUndefined()
  expect(releaseFeedTestSeam.url).toBeUndefined()
  expect(releaseFeedTestSeam.timeoutMs).toBeUndefined()
})

// a fake that listens on every address shares its port with any 127.0.0.1 listener, which then gets all its calls ("Railway isn't
// answering"). The system hands such a port to the fake when another test process is already on it.
test('no other 127.0.0.1 listener can be on a fake’s port', () => {
  const w = world()
  for (const url of [w.railway.url, w.relay.url, w.feed.url]) {
    const second = () => {
      Bun.serve({ hostname: '127.0.0.1', port: Number(new URL(url).port), fetch: () => new Response('taken') }).stop(
        true,
      )
    }
    expect(second, url).toThrow()
  }
})
