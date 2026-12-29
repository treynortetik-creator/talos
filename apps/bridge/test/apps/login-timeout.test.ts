// `apps login` must not wait forever on a stalled server (class 9), and the owner must be told why it stopped (class 5).
import { expect, it } from 'bun:test'
import { runLogin } from '../../src/apps/direct-oauth.ts'
import { serverIdOf } from '../../src/apps/keychain.ts'
import { memSecrets } from './helpers.ts'

it('a server that never answers cannot hang login', async () => {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Promise<Response>(() => {}) })
  try {
    const { secrets } = memSecrets()
    const origin = server.url.origin
    const result = await runLogin({
      serverUrl: `${origin}/mcp`,
      secrets,
      serverId: serverIdOf('stalled', 'local'),
      io: { print() {}, confirm: async () => false },
      guard: { allowedLocalOrigin: origin, timeoutMs: 100 },
      listen: async () => ({ host: '127.0.0.1', port: 9, wait: async () => null, close() {} }),
    })
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('time') })
  } finally {
    server.stop(true)
  }
})
