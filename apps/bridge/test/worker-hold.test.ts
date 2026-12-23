// A thread session's send while Main restarts (hub/client.ts turn, worker/hub-hold.ts, worker/transport.ts): it waits for the hub in
// line, sends once, tells the agent, and fails in words that are true for a worker. The clock is a fake one: the "sleep" moves it,
// and it throws after a few hundred polls, so a wait that never ends fails the test instead of hanging it.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Frame } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { callNote, runCall } from '../src/call-note.ts'
import { SeenTracker } from '../src/context.ts'
import { type HubAckT, HubClient } from '../src/hub/client.ts'
import { nullLogger } from '../src/log.ts'
import { deliverAgentMessage } from '../src/tools/send.ts'
import {
  AnswerLostError,
  MAIN_NOT_ANSWERING,
  MainNotAnsweringError,
  mainNotBack,
  SendCancelledError,
} from '../src/transport.ts'
import { HOLD_CAP_MS, mainVerdict, type Verdict } from '../src/worker/hub-hold.ts'
import type { WorkerStore } from '../src/worker/store.ts'
import { WorkerTransport } from '../src/worker/transport.ts'

type Ack = Partial<HubAckT> & { drop?: true }

/**
 * A real HubClient on a fake clock. `backAt` is when the hub is up again (ms after the start), `acks` what `out` answers in
 * order (`drop` takes the link down with that answer), `onSleep` runs at each poll with the elapsed time.
 */
function rig(
  o: {
    verdict?: () => Verdict
    /** When the hub is up (ms after the start); a list is a series of comings back, each used once. */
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
      verdict: o.verdict ?? (() => 'restarting'),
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
  return { hub, st, transport, outs, elapsed: () => t - t0, polls: () => polls }
}

const frame = (id: string) =>
  ({ v: 1, id, ts: '2026-12-01T00:00:00.000Z', type: 'reply', message: { id: 'm_01' } }) as unknown as Frame
const reply = frame('f_01')
const result = async (send: () => Promise<unknown>) => ({
  content: [{ type: 'text' as const, text: 'sent' }],
  v: await send(),
})

describe('a send while Main restarts', () => {
  test('is held, then delivered once when the hub is back', async () => {
    const r = rig({ backAt: 95_000 })
    expect(await r.transport.sendDurable(reply)).toEqual({ state: 'acked' })
    expect(r.outs).toEqual(['f_01'])
    expect(r.elapsed()).toBe(95_000)
  })

  test('really down (the Talos app is not running) fails at once, in words true for a worker', async () => {
    const r = rig({ verdict: () => 'app_down' })
    const e = await r.transport.sendDurable(reply).catch((x) => x)
    expect(e).toBeInstanceOf(MainNotAnsweringError)
    expect(e.message).toBe(MAIN_NOT_ANSWERING)
    expect(e.message).toBe(
      "Talos's main session on this computer isn't answering, so nothing was sent. Try again in a minute or two.",
    )
    expect(e.message).not.toContain("isn't running")
    expect(r.elapsed()).toBe(0)
    expect(r.outs).toHaveLength(0)
  })

  test('the wait is capped at 3 minutes and fails in the cap words; the next sends then fail at once until a welcome', async () => {
    const r = rig({})
    const e = await r.transport.sendDurable(reply).catch((x) => x)
    expect(e).toBeInstanceOf(MainNotAnsweringError)
    expect(e.why).toBe('cap')
    expect(e.message).toBe(mainNotBack(180_000))
    expect(e.message).toBe(
      "Talos's main session on this computer did not answer within 180 seconds, so nothing was sent. Try again in a few minutes.",
    )
    expect(e.message).not.toMatch(/restarting/)
    expect(r.elapsed()).toBe(HOLD_CAP_MS)
    expect(r.outs).toHaveLength(0)
    const polls = r.polls()
    const again = await r.transport.sendDurable(frame('f_02')).catch((x) => x)
    expect(again.message).toBe(MAIN_NOT_ANSWERING)
    expect(r.polls()).toBe(polls) // no second 3 minutes
    // the hub says welcome: the next send goes
    r.st.connected = true
    ;(r.hub as unknown as { onLine(l: string): void }).onLine(JSON.stringify({ t: 'welcome', thread_id: 'trip' }))
    expect(await r.transport.sendDurable(frame('f_03'))).toEqual({ state: 'acked' })
  })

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

  test('a hub that answers but stays silent is the old "may or may not have gone"', async () => {
    const r = rig({ up: true, acks: [{ code: 'timeout', state: 'refused' }] })
    expect(await r.transport.sendDurable(reply).catch((x) => x)).toBeInstanceOf(AnswerLostError)
    expect(r.outs).toHaveLength(1)
  })
})

describe('a call that ends while its send waits', () => {
  test('sends nothing, even when the hub comes back in the same poll', async () => {
    const ac = new AbortController()
    const r = rig({ backAt: 20_000, onSleep: (e) => e >= 20_000 && ac.abort() })
    const e = await runCall({ signal: ac.signal }, () => result(() => r.transport.sendDurable(reply))).catch((x) => x)
    expect(e).toBeInstanceOf(SendCancelledError)
    expect(r.outs).toHaveLength(0)
    expect(r.elapsed()).toBe(20_000)
  })

  test('a call already over never starts, and a closed client stops the wait', async () => {
    const ac = new AbortController()
    ac.abort()
    const r = rig({})
    expect(
      await runCall({ signal: ac.signal }, () => result(() => r.transport.sendDurable(reply))).catch((x) => x),
    ).toBeInstanceOf(SendCancelledError)
    const c = rig({ onSleep: (e, h) => e >= 5_000 && h.close() })
    expect(await c.transport.sendDurable(reply).catch((x) => x)).toBeInstanceOf(SendCancelledError)
    expect(c.outs).toHaveLength(0)
  })
})

describe('order: a later send never overtakes a held one', () => {
  test('a send that spent its budget in line stays unsent when the hub comes back', async () => {
    const oldTimeout = process.env.MCP_TOOL_TIMEOUT
    process.env.MCP_TOOL_TIMEOUT = '60000'
    try {
      const r = rig({ backAt: 30_000 })
      const first = r.hub.turn(() => r.hub.out(frame('f_a')), 0)
      const second = runCall({}, () => result(() => r.hub.turn(() => r.hub.out(frame('f_b')), 30_000))).catch(
        (error: unknown) => error,
      )
      const [, failure] = await Promise.all([first, second])
      expect(failure).toBeInstanceOf(MainNotAnsweringError)
      expect(r.outs).toEqual(['f_a'])
    } finally {
      if (oldTimeout === undefined) delete process.env.MCP_TOOL_TIMEOUT
      else process.env.MCP_TOOL_TIMEOUT = oldTimeout
    }
  })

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

describe('the tool result and the wiring of the call', () => {
  const ctx = (transport: unknown) =>
    ({
      clock: { now: () => Date.parse('2026-12-01T00:00:00.000Z') },
      store: { addMessage() {}, outboxGet: () => undefined, deleteMessage() {}, setSeq() {} },
      seen: new SeenTracker(),
      transport,
    }) as never
  const message = {
    id: 'm_01',
    thread_id: 'trip',
    author: 'agent',
    kind: 'text',
    text: 'hi',
    format: 'plain',
    attachments: [],
    via: 'headless',
    created_at: '2026-12-01T00:00:00.000Z',
  } as never

  test('a send that failed because Main is not answering is not kept in the Mac history', async () => {
    const deleted: string[] = []
    const c = ctx({ sendDurable: async () => Promise.reject(new MainNotAnsweringError('cap', 180_000)) }) as {
      store: { deleteMessage(id: string): void }
    }
    c.store.deleteMessage = (id) => void deleted.push(id)
    await expect(deliverAgentMessage(c as never, message, { settles: false })).rejects.toThrow(
      /did not answer within 180 seconds/,
    )
    expect(deleted).toEqual(['m_01'])
  })
})

describe('a real hub link', () => {
  let home = ''
  let server: Server | undefined
  afterEach(() => {
    server?.close()
    server = undefined
    if (home) rmSync(home, { recursive: true, force: true })
    home = ''
  })

  test('reconnects in the middle of a hold, and the frame goes once', async () => {
    home = mkdtempSync(join(realpathSync(tmpdir()), 'hold-'))
    mkdirSync(join(home, 'run'))
    const sockPath = join(home, 'run', 'hub.sock')
    const seen: string[] = []
    const client = new HubClient({
      sockPath,
      threadId: 'trip',
      nonce: 'n',
      log: nullLogger,
      reconnectMs: 20,
      hold: { verdict: () => 'restarting', pollMs: 10, capMs: 5_000, noteEveryMs: 1e9 },
    })
    expect(await client.connect()).toBe(false) // no hub yet
    const send = client.turn(() => client.out({ type: 'reply', id: 'f_real' }))
    await new Promise((r) => setTimeout(r, 80)) // timing-ok: the hub appears while the send is held
    server = createServer((s) => {
      s.setEncoding('utf8')
      s.on('data', (chunk: string) => {
        for (const line of chunk.split('\n').filter(Boolean)) {
          const m = JSON.parse(line) as { t: string; frame?: { id: string } }
          if (m.t === 'hello') s.write(`${JSON.stringify({ t: 'welcome', thread_id: 'trip' })}\n`)
          if (m.t === 'out' && m.frame) {
            seen.push(m.frame.id)
            s.write(`${JSON.stringify({ t: 'ack', frame_id: m.frame.id, state: 'sent' })}\n`)
          }
        }
      })
    })
    await new Promise<void>((r) => server?.listen(sockPath, r))
    const ack = await send
    client.close()
    expect(ack.state).toBe('sent')
    expect(seen).toEqual(['f_real'])
  })
})

describe('what the files say about Main (mainVerdict)', () => {
  let dir = ''
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = ''
  })
  const home = () => {
    dir = mkdtempSync(join(realpathSync(tmpdir()), 'hold-'))
    mkdirSync(join(dir, 'run'))
    return dir
  }
  const workers = (h: string, beatMsAgo: number) =>
    writeFileSync(
      join(h, 'workers.json'),
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: new Date(Date.now() - beatMsAgo).toISOString(), workers_supported: true },
        threads: {},
      }),
    )
  const state = (h: string, text: string, ageMs = 0) => {
    const f = join(h, 'run', 'main-state')
    writeFileSync(f, text)
    const at = new Date(Date.now() - ageMs)
    utimesSync(f, at, at)
  }

  test("the owner's Stop (the supervisor's flag) fails at once; their Start clears it", async () => {
    const h = home()
    workers(h, 1_000)
    state(h, 'main=stopped\n')
    writeFileSync(join(h, 'supervisor-stopped'), '2026-12-01T00:00:00.000Z\n')
    expect(mainVerdict(h, Date.now())).toBe('owner_stopped')
    const r = rig({ verdict: () => mainVerdict(h, Date.now()) })
    const e = await r.transport.sendDurable(reply).catch((x) => x)
    expect(e.message).toBe(MAIN_NOT_ANSWERING)
    expect(r.elapsed()).toBe(0)
    rmSync(join(h, 'supervisor-stopped'))
    expect(mainVerdict(h, Date.now())).toBe('idle') // stopped, no flag: the grace applies again
  })
})
