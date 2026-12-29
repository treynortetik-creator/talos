import { describe, expect, test } from 'bun:test'
import type { Frame } from '@talos-app/protocol'
import { callNote, runCall } from '../src/call-note.ts'
import { type HubAckT, HubClient } from '../src/hub/client.ts'
import { nullLogger } from '../src/log.ts'
import { AnswerLostError, SendCancelledError } from '../src/transport.ts'
import { HOLD_CAP_MS } from '../src/worker/hub-hold.ts'
import type { WorkerStore } from '../src/worker/store.ts'
import { WorkerTransport } from '../src/worker/transport.ts'

type Ack = Partial<HubAckT> & { drop?: true }

/**
 * A real HubClient on a fake clock. `backAt` is when the hub is up again (ms after the start), `acks` what `out` answers in
 * order (`drop` takes the link down with that answer), `onSleep` runs at each poll with the elapsed time.
 */
function rig(
  o: {
    backAt?: number | number[]
    acks?: Ack[]
    onSleep?: (elapsed: number, hub: HubClient) => void
    up?: boolean
  } = {},
) {
  let t = 1_000_000
  const t0 = t
  const backs = o.backAt === undefined ? [] : [o.backAt].flat()
  let came = 0
  const st = { connected: o.up === true || backs[0] === 0 }
  const outs: string[] = []
  const acks = [...(o.acks ?? [])]
  let polls = 0
  const hub = new HubClient({
    sockPath: '/nonexistent/run/hub.sock',
    threadId: 'trip',
    nonce: 'n',
    log: nullLogger,
    hold: {
      now: () => t,
      sleep: async (ms, signal) => {
        if (++polls > 400) throw new Error('the wait never ended: more than 400 polls')
        t += ms
        while (came < backs.length && t - t0 >= (backs[came] as number)) {
          st.connected = true
          came++
        }
        o.onSleep?.(t - t0, hub)
        if (signal?.aborted) return
      },
      verdict: () => 'restarting',
      note: callNote,
      capMs: HOLD_CAP_MS,
      pollMs: 1_000,
      noteEveryMs: 15_000,
      idleGraceMs: 15_000,
    },
  })
  Object.defineProperty(hub, 'connected', { get: () => st.connected })
  hub.out = async (frame) => {
    outs.push(frame.id)
    const a = acks.shift() ?? { state: 'sent' }
    if (a.drop || a.code === 'hub_closed') st.connected = false // the link went with the frame in flight
    return { t: 'ack', frame_id: frame.id, state: 'sent', ...a } as HubAckT
  }
  const transport = new WorkerTransport('trip', hub, {} as WorkerStore, nullLogger, () => t)
  return { hub, st, transport, outs }
}

const frame = (id: string) =>
  ({ v: 1, id, ts: '2026-12-01T00:00:00.000Z', type: 'reply', message: { id: 'm_01' } }) as unknown as Frame
const reply = frame('f_01')
const result = async (send: () => Promise<unknown>) => ({
  content: [{ type: 'text' as const, text: 'sent' }],
  v: await send(),
})

describe('a send while Main restarts', () => {
  test('a frame the hub may have taken (the link closed in flight) is not sent again: one try, "may or may not have gone"', async () => {
    const r = rig({ up: true, acks: [{ code: 'hub_closed', state: 'refused' }, { state: 'sent' }] })
    r.hub.out = ((orig) => async (f: { type: string; id: string }) => {
      const a = await orig(f)
      r.st.connected = true // the hub is back for any second try, which must not be made
      return a
    })(r.hub.out)
    const e = await r.transport.sendDurable(reply).catch((x) => x)
    expect(e).toBeInstanceOf(AnswerLostError)
    expect(r.outs).toEqual(['f_01'])
  })

  test('a link that dropped between the wait and the write (nothing written) waits again and sends the same frame once', async () => {
    const r = rig({
      up: true,
      backAt: [30_000],
      acks: [{ code: 'hub_down', state: 'refused', drop: true }, { state: 'sent' }],
    })
    expect(await r.transport.sendDurable(reply)).toEqual({ state: 'acked' })
    expect(r.outs).toEqual(['f_01', 'f_01'])
  })
})
describe('order: a later send never overtakes a held one', () => {
  test('sends held together go in the order they came, and one made while they drain goes last', async () => {
    let late: Promise<unknown> | undefined
    const r = rig({
      backAt: 30_000,
      onSleep: (e) => {
        if (e === 30_000) late = r.transport.sendDurable(frame('f_c')) // the hub is up, f_a and f_b not yet let through
      },
    })
    const a = r.transport.sendDurable(frame('f_a'))
    const b = r.transport.sendDurable(frame('f_b'))
    await Promise.all([a, b, late ?? Promise.resolve()])
    await late
    expect(r.outs).toEqual(['f_a', 'f_b', 'f_c'])
  })

  test('a cancelled send leaves the line and blocks no one', async () => {
    const ac = new AbortController()
    const r = rig({ backAt: 30_000 })
    const a = r.transport.sendDurable(frame('f_a'))
    const b = runCall({ signal: ac.signal }, () => result(() => r.transport.sendDurable(frame('f_b')))).catch((x) => x)
    const c = r.transport.sendDurable(frame('f_c'))
    ac.abort()
    expect(await b).toBeInstanceOf(SendCancelledError)
    await Promise.all([a, c])
    expect(r.outs).toEqual(['f_a', 'f_c'])
  })
})
const status = (id: string) =>
  ({ v: 1, type: 'status', id, ts: '2026-12-01T00:00:00.000Z', thread_id: 'trip', state: 'working' }) as never

test('a worker sees when the hub could not send its status', async () => {
  const { transport } = rig({ up: true, acks: [{ state: 'refused', code: 'not_sent' }] })
  expect(await transport.sendEphemeralChecked(status('s1'))).toBe(false)
})
