import { expect, it } from 'bun:test'
import { lstatSync, mkdtempSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeviceKey, newUlid, signOwnerFrame } from '@talos-app/protocol'
import { Inbound } from '../src/inbound.ts'
import { startLocalChat } from '../src/local-chat.ts'

const tcpOpen = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = connect({ host: '127.0.0.1', port })
    s.once('connect', () => {
      s.destroy()
      resolve(true)
    })
    s.once('error', () => resolve(false))
  })

it('the no-relay chat listens on its Unix socket only, even with PORT set', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lc-'))
  const before = process.env.PORT
  process.env.PORT = '8123'
  const ctx = { paths: { hubDir: join(home, 'run') }, closing: false } as never
  let chat: Awaited<ReturnType<typeof startLocalChat>> | undefined
  try {
    chat = await startLocalChat(ctx, {} as never)
    expect(chat).toBeDefined()
    const sock = join(home, 'run', 'chat.sock')
    expect(lstatSync(sock).isSocket()).toBe(true)
    expect(lstatSync(sock).mode & 0o777).toBe(0o600)
    // served over the socket: refused without the token
    expect((await fetch('http://localhost/', { unix: sock } as never)).status).toBe(403)
    expect(await tcpOpen(8123)).toBe(false)
  } finally {
    chat?.close()
    if (before === undefined) delete process.env.PORT
    else process.env.PORT = before
    rmSync(home, { recursive: true, force: true })
  }
})

it("without a server only the Mac app's own signed answer decides a schedule card or a waiting permission, nothing else", async () => {
  const [mac, other] = [await createDeviceKey(), await createDeviceKey()]
  const answer = async (key = mac, kind = 'schedule', relayUrl?: string, age = 0, waits = false) => {
    const row = { state: 'pending', actor: 'bridge', binding: { kind }, resolution: { action: '' } }
    const now = Date.now()
    const ctx = {
      clock: { now: () => now },
      env: { relayUrl },
      ledger: { get: () => row },
      store: { hasSeen: () => false },
      permission: { askedHere: () => waits },
    }
    const self = Object.assign(Object.create(Inbound.prototype), { ctx, handedOver: new Map() })
    self.lanes = { run: (_: string[], fn: () => Promise<void>) => fn() }
    self.onCardResolve = async () => Object.assign(row.resolution, { action: 'primary' })
    const frame = { type: 'card.resolve', id: newUlid(), card_id: 'c_1', action: 'primary', device_id: mac.deviceId }
    const raw = await signOwnerFrame({ ...frame, ts: new Date(now - age).toISOString() }, key.privateKey)
    return [await self.localCard(raw, raw, { pinnedKey: () => mac.publicJwk }), row.resolution.action]
  }
  expect(await answer()).toEqual([204, 'primary'])
  expect(await answer(other)).toEqual([403, ''])
  expect(await answer(mac, 'permission')).toEqual([409, ''])
  expect(await answer(mac, 'permission', undefined, 0, true)).toEqual([204, 'primary'])
  expect(await answer(other, 'permission', undefined, 0, true)).toEqual([403, ''])
  expect(await answer(mac, 'schedule', 'https://relay.example')).toEqual([503, ''])
  expect(await answer(mac, 'schedule', undefined, 180_000)).toEqual([403, ''])
})
