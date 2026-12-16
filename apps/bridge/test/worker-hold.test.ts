// A thread session's send while Main restarts (hub/client.ts turn, worker/hub-hold.ts, worker/transport.ts): it waits for the hub in
// line, sends once, tells the agent, and fails in words that are true for a worker. The clock is a fake one: the "sleep" moves it,
// and it throws after a few hundred polls, so a wait that never ends fails the test instead of hanging it.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Frame, MainStatus } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { callHeldMs, callNote, callSignal, detachedCall, heldNote, progressNotify, runCall } from '../src/call-note.ts'
import { SeenTracker } from '../src/context.ts'
import { type HubAckT, HubClient } from '../src/hub/client.ts'
import { nullLogger } from '../src/log.ts'
import { mainStateText, writeMainState } from '../src/supervisor/main-state.ts'
import { deliverAgentMessage, sendVoiceFollowUp } from '../src/tools/send.ts'
import {
  AnswerLostError,
  BridgeNotRunningError,
  MAIN_NOT_ANSWERING,
  MainNotAnsweringError,
  mainNotBack,
  NOT_RUNNING,
  RelayRejectedError,
  SendCancelledError,
} from '../src/transport.ts'
import { hubMediaRemote } from '../src/worker/hub-files.ts'
import {
  HOLD_CAP_MS,
  HOLD_MAX_SENDS,
  holdCapMs,
  holdForHub,
  mainVerdict,
  type Verdict,
} from '../src/worker/hub-hold.ts'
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

  test('the caller hears it is held, now and every 15 s, in words that promise nothing', async () => {
    const r = rig({ backAt: 40_000 })
    const heard: Array<[string, number]> = []
    await runCall({ notify: async (text, step) => void heard.push([text, step]) }, () =>
      result(() => r.transport.sendDurable(reply)),
    )
    expect(heard.map((h) => h[1])).toEqual([1, 2, 3]) // at 0, 15 s and 30 s; progress rises each time
    expect(heard[0]?.[0]).toBe(
      "Talos's main session isn't answering yet; holding your message for up to 180 s (0 s so far).",
    )
    expect(heard[2]?.[0]).toContain('(30 s so far)')
    for (const [text] of heard) expect(text).not.toMatch(/restarting|will be sent/)
  })

  test('the final result says the call waited, and a call that did not wait says nothing', async () => {
    const r = rig({ backAt: 95_000 })
    const out = await runCall({}, () => result(() => r.transport.sendDurable(reply)))
    expect(out.content.map((c) => c.text)).toEqual([
      'sent',
      "Talos's main session was not answering; this call waited 95 s for it before it went through.",
    ])
    expect(heldNote(95_000)).toBe(out.content[1]?.text as string)
    const quick = rig({ up: true })
    const q = await runCall({}, () => result(() => quick.transport.sendDurable(reply)))
    expect(q.content).toHaveLength(1)
  })

  test('a call with no way to be told is held all the same, and nothing throws', async () => {
    const r = rig({ backAt: 20_000 })
    expect(await r.transport.sendDurable(reply)).toEqual({ state: 'acked' })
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

  test('a state that is not a start (stopped, a screen) is waited on for the grace, and down after it', async () => {
    const brief = rig({ backAt: 30_000, verdict: () => (brief.elapsed() < 10_000 ? 'idle' : 'restarting') })
    expect(await brief.transport.sendDurable(reply)).toEqual({ state: 'acked' })
    const long = rig({ verdict: () => 'idle' })
    const e = await long.transport.sendDurable(reply).catch((x) => x)
    expect(e.message).toBe(MAIN_NOT_ANSWERING)
    expect(long.elapsed()).toBe(15_000)
  })

  test("a hub's lasting refusal ends the wait at once; one that can pass (not live yet, the plain-hello retry) does not", async () => {
    const lasting = rig({})
    lasting.hub.lastRefusal = { code: 'not_owner', message: 'no' }
    expect(await lasting.transport.sendDurable(reply).catch((x) => x)).toBeInstanceOf(MainNotAnsweringError)
    expect(lasting.elapsed()).toBe(0)
    for (const code of ['worker_unavailable', 'bad_frame']) {
      const r = rig({ backAt: 8_000 })
      r.hub.lastRefusal = { code, message: 'not yet' }
      expect(await r.transport.sendDurable(reply)).toEqual({ state: 'acked' })
      expect(r.elapsed()).toBe(8_000)
    }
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

  test('one budget per call: a second step waits only what the first left', async () => {
    const r = rig({ backAt: [100_000] })
    const e = await runCall({}, () =>
      result(async () => {
        await r.transport.sendDurable(frame('f_01'))
        r.st.connected = false // Main went away again
        return r.transport.sendDurable(frame('f_02'))
      }),
    ).catch((x) => x)
    expect(e.message).toBe(mainNotBack(180_000))
    expect(r.elapsed()).toBe(180_000)
    expect(r.outs).toEqual(['f_01'])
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

  test('a link that drops at every try ends after HOLD_MAX_SENDS tries, never an endless loop', async () => {
    const drop = { code: 'hub_down', state: 'refused', drop: true } as const
    const r = rig({
      up: true,
      backAt: [1_000, 2_000, 3_000, 4_000, 5_000],
      acks: Array.from({ length: 10 }, () => drop),
    })
    // each drop is followed by a wait that ends at the next poll (the hub comes back)
    const e = await r.transport.sendDurable(reply).catch((x) => x)
    expect(e).toBeInstanceOf(MainNotAnsweringError)
    expect(r.outs).toHaveLength(HOLD_MAX_SENDS)
  })

  test('a hub that answers but stays silent is the old "may or may not have gone"', async () => {
    const r = rig({ up: true, acks: [{ code: 'timeout', state: 'refused' }] })
    expect(await r.transport.sendDurable(reply).catch((x) => x)).toBeInstanceOf(AnswerLostError)
    expect(r.outs).toHaveLength(1)
  })

  test("the hub's own refusal is still a refusal, never retried", async () => {
    const r = rig({ up: true, acks: [{ code: 'bad_frame', state: 'refused', message: 'no' }] })
    expect(await r.transport.sendDurable(reply).catch((x) => x)).toBeInstanceOf(RelayRejectedError)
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

  test('the signal is the call own (runCall carries it to the code below)', async () => {
    const ac = new AbortController()
    let seen: AbortSignal | undefined
    await runCall({ signal: ac.signal }, async () => {
      seen = callSignal()
      return { content: [] }
    })
    expect(seen).toBe(ac.signal)
  })
})

describe('order: a later send never overtakes a held one', () => {
  test('time behind an earlier send is included in the final held note', async () => {
    const r = rig({ backAt: 30_000 })
    const first = r.transport.sendDurable(frame('f_a'))
    const second = runCall({}, () => result(() => r.transport.sendDurable(frame('f_b'))))
    const [, answer] = await Promise.all([first, second])
    expect(answer.content.map((c) => c.text)).toEqual(['sent', heldNote(30_000)])
    expect(r.outs).toEqual(['f_a', 'f_b'])
  })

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

  test('the queue deadline rejects a send while the earlier send is still held', async () => {
    const oldTimeout = process.env.MCP_TOOL_TIMEOUT
    process.env.MCP_TOOL_TIMEOUT = '45001'
    const r = rig()
    const earlier = Promise.withResolvers<void>()
    r.hub.hold = async () => {
      await earlier.promise
      return { back: true, heldMs: 0 }
    }
    const first = r.hub.turn(() => r.hub.out(frame('f_a')), 0)
    const abort = new AbortController()
    const watchdog = setTimeout(() => abort.abort(), t(1000))
    try {
      const second = runCall({ signal: abort.signal }, () =>
        result(() => r.hub.turn(() => r.hub.out(frame('f_b')), 30_000)),
      )
      await expect(second).rejects.toThrow(MainNotAnsweringError)
      expect(r.outs).toEqual([])
    } finally {
      clearTimeout(watchdog)
      earlier.resolve()
      await first
      if (oldTimeout === undefined) delete process.env.MCP_TOOL_TIMEOUT
      else process.env.MCP_TOOL_TIMEOUT = oldTimeout
    }
    expect(r.outs).toEqual(['f_a'])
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

describe('the wait stays under the MCP tool timeout', () => {
  test('capped under MCP_TOOL_TIMEOUT by the margin and what a step can still take; the plain cap otherwise; tiny means no wait', () => {
    expect(holdCapMs({})).toBe(180_000)
    expect(holdCapMs({ MCP_TOOL_TIMEOUT: '100000' }, 15_000)).toBe(70_000)
    expect(holdCapMs({ MCP_TOOL_TIMEOUT: '600000' }, 15_000)).toBe(180_000)
    expect(holdCapMs({ MCP_TOOL_TIMEOUT: 'soon' })).toBe(180_000)
    expect(holdCapMs({ MCP_TOOL_TIMEOUT: '5000' }, 15_000)).toBe(0)
  })

  test('a send waits no longer than that, then fails in the cap words', async () => {
    const was = process.env.MCP_TOOL_TIMEOUT
    process.env.MCP_TOOL_TIMEOUT = '100000'
    try {
      const r = rig({})
      const e = await r.transport.sendDurable(reply).catch((x) => x)
      expect(e.message).toBe(mainNotBack(70_000))
      expect(r.elapsed()).toBe(70_000)
      process.env.MCP_TOOL_TIMEOUT = '20000' // too small to wait at all: the plain down words, never "within 0 seconds"
      const tiny = rig({})
      const t = await tiny.transport.sendDurable(reply).catch((x) => x)
      expect(t.message).toBe(MAIN_NOT_ANSWERING)
      expect(tiny.elapsed()).toBe(0)
    } finally {
      if (was === undefined) delete process.env.MCP_TOOL_TIMEOUT
      else process.env.MCP_TOOL_TIMEOUT = was
    }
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

  test('a queued send that waited says queued, and the call note says it waited: both true', async () => {
    const out = await runCall({}, async () => {
      // the wait is charged to the call by the hub client; here a hold of 30 s is made by hand
      const r = rig({ backAt: 30_000 })
      await r.hub.turn(async () => 1)
      const text = await deliverAgentMessage(ctx({ sendDurable: async () => ({ state: 'queued' }) }), message, {
        settles: false,
      })
      return { content: [{ type: 'text' as const, text }] }
    })
    expect(out.content[0]?.text).toBe('queued (id: m_01); the relay is unreachable, will retry')
    expect(out.content[1]?.text).toBe(heldNote(30_000))
  })

  test('a file step that took the wait is told too (the rpc goes after the hub is back)', async () => {
    const r = rig({ backAt: 45_000 })
    r.hub.rpc = async () => ({ ok: true, text: JSON.stringify({ kind: 'file', id: 'a_1' }) })
    const out = await runCall({}, async () => {
      await hubMediaRemote(r.hub)('/nowhere', {})
      return { content: [{ type: 'text' as const, text: 'sent' }] }
    })
    expect(out.content[1]?.text).toBe(heldNote(45_000))
  })

  test('an error result gets no note; the progress notification carries the call token and a rising number', async () => {
    const r = rig({ backAt: 5_000 })
    const out = await runCall({}, async () => {
      await r.hub.turn(async () => 1)
      return { isError: true, content: [{ type: 'text' as const, text: 'no' }] }
    })
    expect(out.content).toHaveLength(1)
    const sent: unknown[] = []
    const n = progressNotify('tok-7', async (m) => void sent.push(m))
    await n?.('held', 1)
    await n?.('still held', 2)
    expect(sent).toEqual([
      { method: 'notifications/progress', params: { progressToken: 'tok-7', progress: 1, message: 'held' } },
      { method: 'notifications/progress', params: { progressToken: 'tok-7', progress: 2, message: 'still held' } },
    ])
    expect(progressNotify(undefined, async () => {})).toBeUndefined()
  })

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

describe('a follow-up that outlives its call', () => {
  test('takes nothing of it: no signal, no used-up budget', async () => {
    const ac = new AbortController()
    let inside: [AbortSignal | undefined, number] | undefined
    let detached: Promise<[AbortSignal | undefined, number]> | undefined
    await runCall({ signal: ac.signal }, async () => {
      const r = rig({ backAt: 30_000 })
      await r.hub.turn(async () => 1) // the call has waited 30 s
      inside = [callSignal(), callHeldMs()]
      detached = detachedCall(async () => {
        await Promise.resolve()
        return [callSignal(), callHeldMs()] as [AbortSignal | undefined, number]
      })
      return { content: [] }
    })
    expect(inside).toEqual([ac.signal, 30_000])
    expect(await detached).toEqual([undefined, 0])
  })

  test('the spoken follow-up of a reply runs outside the call', async () => {
    const ac = new AbortController()
    let seen: [AbortSignal | undefined, number] | undefined
    const hub = {
      turn: async () => {
        seen = [callSignal(), callHeldMs()]
        throw new Error('no audio')
      },
    }
    const ctx = { worker: { hub }, log: { warn() {}, info() {} } } as never
    await runCall({ signal: ac.signal }, async () => {
      await sendVoiceFollowUp(ctx, { id: 'm_1', thread_id: 'trip' } as never, 'hello')
      return { content: [] }
    })
    expect(seen).toEqual([undefined, 0])
  })
})

describe('the command line keeps its words', () => {
  test('NOT_RUNNING and BridgeNotRunningError are unchanged', () => {
    expect(NOT_RUNNING).toBe("Talos isn't running on this computer, so nothing was sent. Start Talos and try again.")
    expect(new BridgeNotRunningError().message).toBe(NOT_RUNNING)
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

  test('no workers.json, or a heartbeat gone stale: the Talos app is not running', () => {
    const h = home()
    expect(mainVerdict(h, Date.now())).toBe('app_down')
    workers(h, 10 * 60_000)
    expect(mainVerdict(h, Date.now())).toBe('app_down')
  })

  test('a fresh heartbeat and no main-state (a Mac): restarting, bounded by the cap', () => {
    const h = home()
    workers(h, 1_000)
    expect(mainVerdict(h, Date.now())).toBe('restarting')
  })

  test('starting, running and the dev-channels screen are a restart; stopped, signin and other screens are idle; a stale file says nothing', () => {
    const h = home()
    workers(h, 1_000)
    for (const s of ['main=starting\n', 'main=running\n', 'main=waiting:dev_channels\n']) {
      state(h, s)
      expect(mainVerdict(h, Date.now())).toBe('restarting')
    }
    for (const s of [
      'main=stopped\n',
      'main=signin\n',
      'main=waiting:trust\n',
      'main=waiting:unknown\nsome screen\n',
    ]) {
      state(h, s)
      expect(mainVerdict(h, Date.now())).toBe('idle')
    }
    state(h, 'main=stopped\n', 5 * 60_000)
    expect(mainVerdict(h, Date.now())).toBe('restarting')
  })

  // What the supervisor itself writes through a planned restart (first-start-wiring publish: writeMainState(mainStateText(status))):
  // running, then stopping and stopped (both read "stopped"), starting, the dev-channels screen it answers by itself, running.
  const status = (phase: MainStatus['phase']) =>
    ({ phase, panePid: null, sessionId: null, restarts: [], bridgeLive: false }) as MainStatus
  const sequence =
    (h: string, steps: Array<[number, MainStatus['phase'], { waiting?: 'dev_channels' }?]>) => (elapsed: number) => {
      for (const [at, phase, extras] of steps)
        if (elapsed === at) writeMainState(h, mainStateText(status(phase), extras))
    }

  test("the supervisor's own restart sequence is waited through, and the hub's return ends it", async () => {
    const h = home()
    workers(h, 1_000)
    writeMainState(h, mainStateText(status('running')))
    const write = sequence(h, [
      [1_000, 'stopping'],
      [4_000, 'stopped'],
      [14_000, 'starting'], // 13 s of "stopped": under the grace
      [20_000, 'starting', { waiting: 'dev_channels' }],
      [60_000, 'running'],
    ])
    const r = rig({
      backAt: 100_000,
      verdict: () => mainVerdict(h, Date.now()),
      onSleep: (e) => write(e),
    })
    expect(await r.transport.sendDurable(reply)).toEqual({ state: 'acked' })
    expect(r.elapsed()).toBe(100_000)
  })

  test('a Main that stays stopped is down after the grace, not after the cap', async () => {
    const h = home()
    workers(h, 1_000)
    const write = sequence(h, [[1_000, 'stopped']])
    const r = rig({ verdict: () => mainVerdict(h, Date.now()), onSleep: (e) => write(e) })
    const e = await r.transport.sendDurable(reply).catch((x) => x)
    expect(e.message).toBe(MAIN_NOT_ANSWERING)
    expect(r.elapsed()).toBe(16_000)
  })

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

  test('a Main that stayed idle past the grace makes later calls fail at once until a welcome', async () => {
    const r = rig({ verdict: () => 'idle' })
    expect((await r.transport.sendDurable(reply).catch((x) => x)).message).toBe(MAIN_NOT_ANSWERING)
    expect(r.elapsed()).toBe(15_000)
    const polls = r.polls()
    expect((await r.transport.sendDurable(frame('f_02')).catch((x) => x)).message).toBe(MAIN_NOT_ANSWERING)
    expect(r.polls()).toBe(polls)
    expect(r.elapsed()).toBe(15_000)
  })

  test('holdForHub itself: connected is returned at once', async () => {
    const out = await holdForHub(
      { connected: true },
      {
        now: () => 0,
        sleep: async () => {},
        verdict: () => 'app_down',
        note: () => {},
        capMs: 1,
        pollMs: 1,
        noteEveryMs: 1,
        idleGraceMs: 1,
      },
    )
    expect(out).toEqual({ back: true, heldMs: 0 })
  })

  test('a wall clock correction does not extend the hub wait budget', async () => {
    const { spyOn } = await import('bun:test')
    const { realHold } = await import('../src/worker/hub-hold.ts')
    let elapsed = 0
    // the wall clock steps back one minute after the first second; the monotonic clock only moves with the simulated sleep
    const wall = spyOn(Date, 'now').mockImplementation(() => 100_000 + elapsed - (elapsed >= 1000 ? 60_000 : 0))
    const monotonic = spyOn(performance, 'now').mockImplementation(() => elapsed)
    try {
      const result = await holdForHub(
        { connected: false },
        {
          ...realHold(() => 'restarting'),
          capMs: 3_000,
          note: () => {},
          sleep: async (ms) => {
            elapsed += ms
          },
        },
      )
      expect(result.back).toBe(false)
      expect(elapsed).toBe(3_000)
    } finally {
      wall.mockRestore()
      monotonic.mockRestore()
    }
  })
})
