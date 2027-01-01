// The Mac's half of the Nyx sign-in hop, as far as it goes today: it can list nyx-read/1, send `nyx.connect`, and hands a
// relay `nyx.callback` to one hook (and to nothing else: the code never reaches the general frame handler or a log).
import { afterEach, describe, expect, test } from 'bun:test'
import { generateBridgeKey } from '@talos-app/protocol'
import type { KeyMaterial } from '../src/keys.ts'
import { createLogger } from '../src/log.ts'
import type { RelayClient } from '../src/relay-client.ts'
import { closeClients, readyClient, until } from './relay-client-fake.ts'

const STATE = 'S'.repeat(43)
const CODE = 'code-secret-qq91'
const ISS = 'https://nyx.example.com'

afterEach(closeClients)

async function connected(setup: (c: RelayClient) => void) {
  const k = await generateBridgeKey()
  const key: KeyMaterial = { privateKey: k.privateKey, publicKeyB64: k.publicKeyB64, keyId: k.keyId }
  const general: Array<Record<string, unknown>> = []
  const lines: string[] = []
  const bad: Array<{ raw: unknown; message: string }> = []
  const ready = await readyClient(key, setup, {
    log: createLogger(null, 'debug', (l: string) => lines.push(l)),
    events: {
      onFrame: (raw) => general.push(raw as Record<string, unknown>),
      onBadFrame: (raw, message) => bad.push({ raw, message }),
    },
  })
  return { ...ready, general, bad, lines }
}

describe('nyx sign-in on the Mac', () => {
  test('only a valid callback reaches the sign-in hook and its code stays private', async () => {
    const got: unknown[] = []
    const { ws, general, bad, lines } = await connected((c) => {
      c.onNyxCallback = (cb) => got.push(cb)
    })
    ws.deliver('nyx.callback', { state: 'short', code: CODE, iss: ISS })
    ws.deliver('nyx.callback', { state: STATE, code: CODE, iss: ISS, extra: 1 })
    ws.deliver('nyx.callback', { state: STATE, code: CODE, iss: ISS })
    await until(() => got.length > 0, 'hook')
    expect(got).toEqual([{ state: STATE, code: CODE, iss: ISS }])
    expect(general).toEqual([])
    expect(bad).toEqual([])
    expect(lines.join('')).not.toContain(CODE)
  })
})
