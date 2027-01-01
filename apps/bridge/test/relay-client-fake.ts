// A real RelayClient on the fake socket, signed in and ready.
import { realClock } from '../src/clock.ts'
import type { KeyMaterial } from '../src/keys.ts'
import { createLogger, type Logger } from '../src/log.ts'
import { RelayClient } from '../src/relay-client.ts'
import { FakeSocket } from './fake-socket.ts'

const RealSocket = globalThis.WebSocket
const clients: RelayClient[] = []

/** For a test file's afterEach: the real socket back, every client stopped. */
export async function closeClients() {
  ;(globalThis as { WebSocket: unknown }).WebSocket = RealSocket
  FakeSocket.made = []
  for (const c of clients.splice(0)) await c.stop()
}

export const until = async (ok: () => boolean, what: string) => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5))
  if (!ok()) throw new Error(`timed out: ${what}`)
}

export async function readyClient(
  key: KeyMaterial,
  setup: (c: RelayClient) => void,
  over: { log?: Logger; events?: Partial<ConstructorParameters<typeof RelayClient>[0]['events']> } = {},
) {
  ;(globalThis as { WebSocket: unknown }).WebSocket = FakeSocket
  const client = new RelayClient({
    relayUrl: 'http://127.0.0.1:1',
    loadKeys: async () => [key],
    client: { name: 'test', version: '0' },
    features: () => [],
    agentConfigRev: () => 0,
    clock: realClock,
    log: over.log ?? createLogger(null, 'error', () => {}),
    random: () => 0,
    events: { onReady() {}, onFrame() {}, onBadFrame() {}, onDisconnect() {}, onSuperseded() {}, ...over.events },
  })
  setup(client)
  clients.push(client)
  client.start()
  await until(() => FakeSocket.made.length > 0, 'socket')
  const ws = FakeSocket.made[0] as FakeSocket
  ws.deliver('challenge', { nonce: 'n'.repeat(43), server_time: 1_700_000_000, relay_host: '127.0.0.1:1', protocol: 1 })
  await until(() => ws.sent.some((f) => f.type === 'hello'), 'hello')
  ws.deliver('ready', {
    session_id: 'sess_test',
    policy: { max_frame_bytes: 65536, ping_ms: 60_000 },
    server_seq: 0,
    presence: { bridge_online: true, last_seen: null, queue_depth: 0 },
    features: [],
  })
  await until(() => client.connected, 'ready')
  return { client, ws }
}
