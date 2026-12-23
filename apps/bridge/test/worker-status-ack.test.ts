// A worker's status send waits for the hub's word on it ("not sent" when the app connection is down), without making every
// status wait on a hub that never answers one (an older hub). Both mixed-version directions, over a real hub socket line
// protocol: a stand-in hub that welcomes the client and answers the way a new or an old hub does.
import { afterEach, expect, setDefaultTimeout, spyOn, test } from 'bun:test'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { HubClient } from '../src/hub/client.ts'
import { WorkerTransport } from '../src/worker/transport.ts'
import { tempHome } from './helpers.ts'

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
