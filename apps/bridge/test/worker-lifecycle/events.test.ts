// events(): what happened to a session, one event each, not coalesced. `exited` carries how the pane ended and what asked for it;
// `turn_ended` says a running session went idle at its prompt (the idle detector that already feeds last_turn_at), once per turn.
import { afterEach, describe, expect, it } from 'bun:test'
import { WORKER_TIMING } from '@talos-app/protocol'
import { writeWake } from '../../src/worker/files.ts'
import type { WorkerEvent } from '../../src/worker-lifecycle/index.ts'
import { cleanupHomes, live, setup } from './harness.ts'
import { discardTraces } from './trace.ts'

afterEach(cleanupHomes)
afterEach(discardTraces) // these scenarios have no golden trace

type Iter = AsyncIterator<WorkerEvent>
/** The next event, or null when the stream has ended. */
const next = async (it: Iter) => {
  const r = await it.next()
  return r.done ? null : r.value
}
const stream = (x: ReturnType<typeof setup>) => x.lifecycle.events()[Symbol.asyncIterator]()
/** The events the stream holds right now (it is not waited for beyond them). */
async function drain(x: ReturnType<typeof setup>, it: Iter, n: number): Promise<WorkerEvent[]> {
  const out: WorkerEvent[] = []
  for (let i = 0; i < n; i++) {
    const e = await Promise.race([next(it), new Promise<'none'>((r) => setTimeout(() => r('none'), 50))]) // timing-ok: only to stop a read that has nothing to say
    if (e === 'none' || e === null) break
    out.push(e)
  }
  void x
  return out
}

describe('exited', () => {
  it('an exit nobody asked for carries its code, and asked: null', async () => {
    const x = setup()
    const it = stream(x)
    await live(x)
    const pid = x.host().pid
    x.host().exit(3)
    await x.tick()
    expect(await drain(x, it, 3)).toEqual([
      {
        kind: 'exited',
        at: new Date(x.wall()).toISOString(),
        thread: 'trip',
        sessionId: x.m.entry('trip')?.session_id ?? null,
        pid,
        code: 3,
        signal: null,
        hostLost: false,
        asked: null,
        transcriptPath: null,
      },
    ])
  })

  it('an exit by a signal carries the signal and no code', async () => {
    const x = setup()
    const it = stream(x)
    await live(x)
    x.host().exit(null, 9)
    await x.tick()
    expect(await drain(x, it, 3)).toMatchObject([
      { kind: 'exited', code: null, signal: 9, asked: null, hostLost: false },
    ])
  })

  it('the owner’s stop is asked: stop', async () => {
    const x = setup()
    const it = stream(x)
    await live(x)
    await x.m.stop('trip')
    x.host().exit(0)
    await x.tick()
    expect(await drain(x, it, 3)).toMatchObject([{ kind: 'exited', code: 0, asked: 'stop' }])
  })

  for (const [what, ask, want] of [
    ['an idle park', { park: 'idle' as const }, 'idle'],
    ['a cap park', { park: 'cap' as const }, 'cap'],
    ['a park the owner asked for', { park: 'owner' as const }, 'owner'],
    ['a restart', { restart: true }, 'restart'],
  ] as const)
    it(`${what} is asked: ${want}`, async () => {
      const x = setup({ saved: () => true })
      const it = stream(x)
      await live(x)
      if ('restart' in ask) await x.m.restart('trip')
      else await x.m.park('trip', ask.park)
      x.host().exit(0)
      await x.tick()
      expect(await drain(x, it, 2)).toMatchObject([{ kind: 'exited', code: 0, asked: want }])
    })

  it('a stop asked while a park is on its way is the last word: asked: stop', async () => {
    const x = setup()
    const it = stream(x)
    await live(x)
    await x.m.park('trip', 'idle')
    await x.m.stop('trip')
    x.host().exit(0)
    await x.tick()
    expect(await drain(x, it, 2)).toMatchObject([{ kind: 'exited', asked: 'stop' }])
  })

  it('a pane whose exit never comes (the host lost it) is hostLost, asked as it was', async () => {
    const x = setup()
    const it = stream(x)
    await live(x)
    const h = x.host()
    h.running = false // gone without an exit: nothing to signal, tmux says "gone"
    await x.m.park('trip', 'idle')
    await x.tick(WORKER_TIMING.park_grace_s + 6)
    const [e] = await drain(x, it, 2)
    expect(e).toMatchObject({ kind: 'exited', hostLost: true, code: null, signal: null, asked: 'idle' })
  })

  it('the session’s transcript, when the port can find it', async () => {
    const x = setup({ transcript: (_cwd, id) => `/home/alex/.claude/projects/-home-alex-trip/${id}.jsonl` })
    const it = stream(x)
    await live(x)
    const id = x.m.entry('trip')?.session_id
    x.host().exit(1)
    await x.tick()
    expect((await drain(x, it, 1))[0]).toMatchObject({
      kind: 'exited',
      transcriptPath: `/home/alex/.claude/projects/-home-alex-trip/${id}.jsonl`,
    })
  })
})

describe('turn_ended', () => {
  const wake = (x: ReturnType<typeof setup>) =>
    writeWake(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: ['m_01HZZZZZZZZZZZZZZZZZZZZZZZ'],
      at: new Date(x.wall()).toISOString(),
      reason: 'message',
      action: 'pointer',
    })
  /** A turn that begins when the line goes in, draws, and goes quiet. */
  async function oneTurn(x: ReturnType<typeof setup>) {
    wake(x)
    await x.tick(2)
    await x.tick(5) // the line is typed and submitted; the turn begins
    x.host().output = x.wall()
    await x.tick(1)
    for (let i = 0; i <= WORKER_TIMING.busy_window_s + 1; i++) await x.tick(1)
  }

  it('fires once when the running session goes idle at its prompt, not on every quiet look after it', async () => {
    const x = setup()
    const it = stream(x)
    await live(x)
    await oneTurn(x)
    for (let i = 0; i < 5; i++) await x.tick(1)
    const got = await drain(x, it, 3)
    expect(got).toMatchObject([
      { kind: 'turn_ended', thread: 'trip', sessionId: x.m.entry('trip')?.session_id ?? null, transcriptPath: null },
    ])
    expect(got[0]).toMatchObject({ at: x.m.entry('trip')?.last_turn_at })
  })

  it('fires again for the next turn', async () => {
    const x = setup()
    const it = stream(x)
    await live(x)
    await oneTurn(x)
    await oneTurn(x)
    expect((await drain(x, it, 4)).map((e) => e.kind)).toEqual(['turn_ended', 'turn_ended'])
  })

  it('is not fired by a session that never ran a turn', async () => {
    const x = setup()
    const it = stream(x)
    await live(x)
    for (let i = 0; i < 20; i++) await x.tick(1)
    expect(await drain(x, it, 2)).toEqual([])
  })
})

describe('the stream', () => {
  it('keeps the newest and says what it dropped when a reader is slower than the buffer', async () => {
    const x = setup({ saved: () => true, eventBuffer: 2 })
    const it = stream(x)
    for (let round = 0; round < 3; round++) {
      await live(x)
      x.host().exit(1 + round)
      await x.tick(3)
    }
    const got = await drain(x, it, 5)
    expect(got.map((e) => e.kind)).toEqual(['dropped', 'exited', 'exited'])
    expect(got[0]).toEqual({ kind: 'dropped', count: 1 })
    expect(got.slice(1).map((e) => (e.kind === 'exited' ? e.code : null))).toEqual([2, 3])
  })

  it('ends on detach, after what it still holds', async () => {
    const x = setup()
    const it = stream(x)
    await live(x)
    x.host().exit(4)
    await x.tick()
    const waiting = next(it) // the exit, which is there
    expect(await waiting).toMatchObject({ kind: 'exited', code: 4 })
    const pending = next(it) // nothing more: waits
    await x.lifecycle.detach()
    expect(await pending).toBeNull()
    expect(await next(it)).toBeNull()
  })

  it('a stream opened after the events still reads them (the newest, up to the buffer)', async () => {
    const x = setup()
    await live(x)
    x.host().exit(5)
    await x.tick()
    const late = stream(x)
    expect(await drain(x, late, 2)).toMatchObject([{ kind: 'exited', code: 5 }])
  })
})
