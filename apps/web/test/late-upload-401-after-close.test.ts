// @vitest-environment node
// An upload that was already going when the session ended gets its 401 later. That answer belongs to the session that
// ended: it must not mark the next session as signed out (it would wipe it, queue included).
import { describe, expect, it, vi } from 'vitest'
import { createHttp } from '../src/lib/http.ts'
import { HttpsSocket } from '../src/lib/https-socket.ts'
import type { SocketCtx } from '../src/lib/socket-ctx.ts'
import { probeSession } from '../src/lib/socket-retry.ts'
import { createSocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage } from '../src/lib/storage.ts'

const RELAY = () => Response.json({ error: 'unauthorized', reason: 'logged_out' }, { status: 401 })
/** What a company proxy or a sign-in portal answers in the relay's place. */
const PROXY = () => new Response('<h1>Sign in to the network</h1>', { status: 401 })

function setup(reply = RELAY) {
  let answer!: () => void
  const held = new Promise<void>((r) => {
    answer = r
  })
  const client = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: 'ws://127.0.0.1:9/ws',
    isOnline: () => false,
    fetchImpl: (async () => {
      await held
      return reply()
    }) as typeof fetch,
  })
  return { client, answer }
}
const upload = (c: ReturnType<typeof setup>['client']) =>
  c.uploadMedia(new Blob(['x'], { type: 'text/plain' }), { name: 'a.txt' }).catch((e: unknown) => e)

describe('a 401 that answers an upload', () => {
  it('marks the live session as signed out', async () => {
    const { client, answer } = setup()
    const p = upload(client)
    answer()
    await p
    expect(client.meta.getState()).toMatchObject({ authFailed: true, authReason: 'logged_out' })
    client.close()
  })

  it("signs nobody out when it is not the relay's, nor does the check after refused connections or the link over HTTPS", async () => {
    const { client, answer } = setup(PROXY)
    const p = upload(client)
    answer()
    expect(await p).toMatchObject({ status: 401 })
    expect(client.meta.getState().authFailed).toBe(false)
    client.close()
    for (const [reply, said] of [
      [PROXY, 0],
      [RELAY, 1],
    ] as const) {
      const setMeta = vi.fn()
      const http = createHttp((async () => reply()) as typeof fetch)
      await probeSession({ http, setMeta, set: vi.fn(), closed: false } as unknown as SocketCtx)
      expect(setMeta).toHaveBeenCalledTimes(said)
      // the live connection over HTTPS (#2320) asks all the time, on just such networks
      const code = await new Promise((r) => {
        new HttpsSocket(http).onclose = (ev) => r(ev.code)
      })
      expect(code).toBe(said ? 4401 : 1006)
    }
  })

  it('does nothing to a new session that started after the close', async () => {
    const { client, answer } = setup()
    const p = upload(client)
    client.close()
    await client.ensureDevice()
    await client.start({ pinned: true }).catch(() => {})
    answer()
    await p
    expect(client.meta.getState().authFailed).toBe(false)
    client.close()
  })
})
