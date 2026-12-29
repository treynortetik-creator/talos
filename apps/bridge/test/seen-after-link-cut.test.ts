// An agent that reads an owner message while a link is down: the phone still hears "seen" once it is back (held-seen.ts).
import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:net'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import type { HubClient } from '../src/hub/client.ts'
import { pgidOf } from '../src/hub/server.ts'
import { nullLogger } from '../src/log.ts'
import { type Harness, sleep, startHarness, waitFor } from './helpers.ts'

const NONCE = 'test-nonce-0123456789abcdef'
let h: Harness | undefined
let worker: Bridge | undefined
let client: HubClient | undefined
let server: Server | undefined
afterEach(async () => {
  await worker?.stop()
  worker = undefined
  await h?.stop()
  h = undefined
  client?.close()
  client = undefined
  server?.close()
  server = undefined
})

const run = async (cut: boolean) => {
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  const hh = h
  await waitFor(() => existsSync(join(hh.home, 'run', 'hub.sock')))
  mkdirSync(join(hh.home, 'workers', 'trip'), { recursive: true })
  writeFileSync(join(hh.home, 'workers', 'trip', 'nonce'), NONCE)
  writeFileSync(
    join(hh.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true, reads_control: true },
      threads: {
        trip: {
          state: 'live',
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
          tmux: 't-trip',
          pane_pid: pgidOf(process.pid) as number,
          cwd: hh.home,
          error: null,
        },
      },
    }),
  )
  const w = await Bridge.create({
    env: loadEnv({
      TALOS_APP_HOME: hh.home,
      TALOS_APP_RELAY_URL: hh.relay.httpUrl,
      TALOS_APP_WORKER_THREAD: 'trip',
      TALOS_APP_WORKER_NONCE: NONCE,
    }),
    logger: nullLogger,
  })
  worker = w
  expect(await w.startWorker()).toBe(true)
  const sent = await hh.app.sendMessage('trip', 'Which hotel did you book?')
  const id = (sent as { client_msg_id: string }).client_msg_id
  const receipts = () =>
    hh.relay.frames
      .filter((f) => f.direction === 'from_bridge' && f.raw.type === 'receipt' && f.raw.message_id === id)
      .map((f) => String(f.raw.state))
  await waitFor(() => receipts().includes('delivered'), 4000, 'delivered')
  if (cut) {
    hh.relay.blackHole = true // a reconnect gets no `ready` until the network is back
    hh.relay.dropBridge()
    await waitFor(() => hh.bridge.client?.connected !== true, 4000, 'the link to go down')
  }
  const got = JSON.parse((await w.callTool('read_inbound', {})).content[0]?.text ?? '{}')
  expect(got.messages).toHaveLength(1) // the agent has read it
  if (cut) {
    await sleep(t(300)) // the receipt crosses hub.sock and finds the relay gone
    expect(receipts()).not.toContain('seen')
    hh.relay.blackHole = false
    hh.relay.dropBridge()
    await waitFor(() => hh.bridge.client?.connected === true, 15_000, 'the link to be back')
  }
  const r = await w.callTool('reply', { thread_id: 'trip', text: 'The Grand.' })
  expect(r.isError).toBeFalsy()
  await waitFor(() => receipts().includes('seen'), 4000, 'seen')
  expect(receipts().filter((s) => s === 'seen')).toHaveLength(1)
}
test('read during a short link cut: the phone still hears "seen" once the link is back', () => run(true), t(30_000))
