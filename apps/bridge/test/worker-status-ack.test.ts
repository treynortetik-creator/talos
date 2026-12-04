// A worker's status send waits for the hub's word on it ("not sent" when the app connection is down), without making every
// status wait on a hub that never answers one (an older hub). Both mixed-version directions, over a real hub socket line
// protocol: a stand-in hub that welcomes the client and answers the way a new or an old hub does.
import { afterEach, expect, setDefaultTimeout, spyOn, test } from 'bun:test'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { HubClient } from '../src/hub/client.ts'
import { WorkerTransport } from '../src/worker/transport.ts'
import { tempHome, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

const servers: Server[] = []
const clients: HubClient[] = []
afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()))
})

const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never
const status = (id: string) =>
  ({ v: 1, type: 'status', id, ts: '2026-12-01T00:00:00.000Z', thread_id: 'trip', state: 'working' }) as never

/** A hub that welcomes each connection; `answers` says what it does with a status line: ack it, refuse it as not sent, or stay silent (an older hub). */
async function fakeHub(answers: { mode: 'ack' | 'not_sent' | 'silent' }) {
  const sock = join(tempHome(), 'hub.sock')
  const conns: Socket[] = []
  const seen: string[] = []
  const s = createServer((c) => {
    conns.push(c)
    let buf = ''
    c.setEncoding('utf8')
    c.on('error', () => {})
    c.on('data', (d: string) => {
      buf += d
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const msg = JSON.parse(buf.slice(0, nl)) as { t: string; frame?: { id: string } }
        buf = buf.slice(nl + 1)
        if (msg.t === 'hello') c.write(`${JSON.stringify({ t: 'welcome', thread_id: 'trip' })}\n`)
        else if (msg.t === 'out' && msg.frame) {
          seen.push(msg.frame.id)
          if (answers.mode === 'ack')
            c.write(`${JSON.stringify({ t: 'ack', frame_id: msg.frame.id, state: 'sent' })}\n`)
          if (answers.mode === 'not_sent')
            c.write(
              `${JSON.stringify({ t: 'ack', frame_id: msg.frame.id, state: 'refused', code: 'not_sent', message: 'down' })}\n`,
            )
        }
      }
    })
  }).listen(sock)
  servers.push(s)
  await new Promise<void>((r) => s.once('listening', () => r()))
  return {
    sock,
    seen,
    drop: () => {
      for (const c of conns.splice(0)) c.destroy()
    },
  }
}

async function worker(sockPath: string, features?: string[]) {
  const client = new HubClient({
    sockPath,
    threadId: 'trip',
    nonce: 'n'.repeat(20),
    log,
    reconnectMs: 20,
    ...(features ? { features } : {}),
  })
  clients.push(client)
  expect(await client.connect()).toBe(true)
  // a short wait stands in for the 2 s one: the learning is the same
  return { client, transport: new WorkerTransport('trip', client, {} as never, log, () => Date.now(), 80) }
}

test('a hub that answers: not sent is seen by the worker, and every status waits for its word', async () => {
  const hub = await fakeHub({ mode: 'not_sent' })
  const { client, transport } = await worker(hub.sock)
  const out = spyOn(client, 'out')
  expect(await transport.sendEphemeralChecked(status('s1'))).toBe(false)
  expect(await transport.sendEphemeralChecked(status('s2'))).toBe(false)
  expect(out).toHaveBeenCalledTimes(2)
  hub.drop()
})

test('a hub that acks: sent, and the next status still waits for its own word', async () => {
  const hub = await fakeHub({ mode: 'ack' })
  const { client, transport } = await worker(hub.sock)
  const out = spyOn(client, 'out')
  expect(await transport.sendEphemeralChecked(status('s1'))).toBe(true)
  expect(await transport.sendEphemeralChecked(status('s2'))).toBe(true)
  expect(out).toHaveBeenCalledTimes(2)
})

test('an older hub never answers: the first status waits, then the connection is learned as deaf and the rest are fire and forget', async () => {
  const hub = await fakeHub({ mode: 'silent' })
  const { client, transport } = await worker(hub.sock)
  const out = spyOn(client, 'out')
  const fire = spyOn(client, 'fire')
  expect(await transport.sendEphemeralChecked(status('s1'))).toBe(true) // taken as sent
  expect(out).toHaveBeenCalledTimes(1)
  expect(await transport.sendEphemeralChecked(status('s2'))).toBe(true)
  expect(await transport.sendEphemeralChecked(status('s3'))).toBe(true)
  expect(out).toHaveBeenCalledTimes(1) // no more waiting
  expect(fire).toHaveBeenCalledTimes(2)
  await waitFor(() => hub.seen.length === 3, 2000, 'the hub to see all three')
})

test('the lesson is for one connection: a new welcome (a restarted, maybe newer, hub) is waited on again', async () => {
  const mode = { mode: 'silent' as 'ack' | 'not_sent' | 'silent' }
  const hub = await fakeHub(mode)
  const { client, transport } = await worker(hub.sock)
  const out = spyOn(client, 'out')
  await transport.sendEphemeralChecked(status('s1'))
  await transport.sendEphemeralChecked(status('s2'))
  expect(out).toHaveBeenCalledTimes(1)
  const welcomes = client.welcomeCount
  mode.mode = 'not_sent'
  hub.drop()
  await waitFor(() => client.welcomeCount > welcomes && client.connected, 5000, 'the client to be welcomed again')
  expect(await transport.sendEphemeralChecked(status('s3'))).toBe(false)
  expect(out).toHaveBeenCalledTimes(2)
})

test('a worker that does not wait (an older one) is not hurt by a hub that acks every status', async () => {
  const hub = await fakeHub({ mode: 'ack' })
  const { client } = await worker(hub.sock)
  expect(client.fire(status('s1'))).toBe(true) // the ack that comes back has nobody waiting for it
  await waitFor(() => hub.seen.length === 1, 2000, 'the hub to see it')
  const next = client.out(status('s2'), 2000)
  expect((await next).state).toBe('sent') // and the next frame's own ack is still matched
  expect(client.connected).toBe(true)
})
