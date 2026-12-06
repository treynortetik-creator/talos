// "Behind the curtain" through the real Bridge: a signed `thread.trace.request` from a (fake) app returns the trace of a thread the SDK
// runner hosts, in pages; a thread that is not on the SDK gets an empty page; with no SDK thread the Mac answers a fixed error.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { newUlid, WorkerEntry } from '@talos-app/protocol'
import { type FakeApp, mkFrame, t } from '@talos-app/testkit'
import { fileSdkStore } from '../../src/sdk-thread/store.ts'
import { TraceStore } from '../../src/sdk-thread/trace.ts'
import { type Harness, startHarness, waitFor } from '../helpers.ts'

setDefaultTimeout(t(60_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const ask = async (app: FakeApp, thread: string, after: number, limit = 50, more: Record<string, unknown> = {}) => {
  const f = await app.sign({
    ...mkFrame('thread.trace.request'),
    request_id: newUlid(),
    thread_id: thread,
    after_seq: after,
    limit,
    ...more,
  })
  app.send(f)
  return `${f.request_id as string}|${f.id as string}`
}
const answers = (x: Harness, key: string) => {
  const [rid, fid] = key.split('|')
  return x.app.rec.frames
    .filter((r) => r.direction === 'in' && (r.raw.request_id === rid || r.raw.ref === fid))
    .map((r) => r.raw)
}

const seed = (x: Harness) => {
  const entry = WorkerEntry.parse({ state: 'live', tmux: 't-general', cwd: '/home/alex/general', runtime: 'sdk' })
  fileSdkStore(x.home).save('general', { entry, owed: false, start: null })
  const s = new TraceStore({ home: x.home, now: () => Date.now() })
  for (let i = 1; i <= 3; i++)
    s.append('general', { type: 'assistant', message: { content: [{ type: 'text', text: `m${i}` }] } })
}

describe('thread.trace.request through the real Bridge', () => {
  test('a signed ask pages the trace of an SDK thread, oldest first', async () => {
    h = await startHarness()
    seed(h)
    const rid = await ask(h.app, 'general', 0, 2)
    await waitFor(() => answers(h as Harness, rid).length > 0, 5000, 'thread.trace.response')
    const a = answers(h, rid)[0] as {
      type: string
      events: Array<{ seq: number; text: string }>
      next_seq: number
      has_more: boolean
    }
    expect(a.type).toBe('thread.trace.response')
    expect(a.events.map((e) => e.text)).toEqual(['m1', 'm2'])
    expect(a).toMatchObject({ next_seq: 2, has_more: true })
    const rid2 = await ask(h.app, 'general', a.next_seq)
    await waitFor(() => answers(h as Harness, rid2).length > 0, 5000, 'second page')
    expect((answers(h, rid2)[0] as { events: unknown[] }).events.length).toBe(1)
  })

  test('a signed before_seq ask is answered with the newest page, prev_seq and has_older, through the real schema', async () => {
    h = await startHarness()
    seed(h)
    const rid = await ask(h.app, 'general', 0, 2, { before_seq: 0, live: true })
    await waitFor(() => answers(h as Harness, rid).length > 0, 5000, 'newest page')
    const a = answers(h, rid)[0] as {
      type: string
      events: Array<{ text: string }>
      prev_seq: number
      has_older: boolean
      live: unknown[]
    }
    expect(a.type).toBe('thread.trace.response')
    expect(a.events.map((e) => e.text)).toEqual(['m2', 'm3'])
    expect(a).toMatchObject({ prev_seq: 2, has_older: true, live: [] })
  })

  test('an ask with no new field gets the old answer through the Bridge (no prev_seq)', async () => {
    h = await startHarness()
    seed(h)
    const rid = await ask(h.app, 'general', 0, 1)
    await waitFor(() => answers(h as Harness, rid).length > 0, 5000, 'answer')
    expect(answers(h, rid)[0]).not.toHaveProperty('prev_seq') // an old-style ask gets the old-style answer
  })

  test('a thread that is not on the SDK has nothing to read: an empty page, and its file is never opened', async () => {
    h = await startHarness()
    seed(h)
    new TraceStore({ home: h.home, now: () => Date.now() }).append('other', {
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'x' }] },
    })
    const rid = await ask(h.app, 'other', 0)
    await waitFor(() => answers(h as Harness, rid).length > 0, 5000, 'empty page')
    expect(answers(h, rid)[0]).toMatchObject({ type: 'thread.trace.response', events: [], has_more: false })
  })

  test('with no SDK thread at all the Mac answers a fixed error', async () => {
    h = await startHarness()
    const rid = await ask(h.app, 'general', 0)
    await waitFor(() => answers(h as Harness, rid).length > 0, 5000, 'error')
    expect(answers(h, rid)[0]).toMatchObject({ type: 'error' })
  })
})

test('answers a signed Main trace read without a dedicated SDK thread', async () => {
  h = await startHarness({ env: { TALOS_APP_MAIN_RUNTIME: 'sdk' } })
  const { mainTraceStore } = await import('../../src/sdk-thread/trace-service.ts')
  mainTraceStore({ home: h.home, now: Date.now }).append('main', {
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'ready' }] },
  })
  const rid = await ask(h.app, 'main', 0)
  await waitFor(() => answers(h as Harness, rid).length > 0, 5000, 'Main trace page')
  expect(answers(h, rid)[0]).toMatchObject({
    type: 'thread.trace.response',
    thread_id: 'main',
    events: [{ kind: 'assistant_message', text: 'ready' }],
  })
  const recent = await ask(h.app, 'main', 0, 1, { before_seq: 0, live: true })
  await waitFor(() => answers(h as Harness, recent).length > 0, 5000, 'newest Main trace page')
  expect(answers(h, recent)[0]).toMatchObject({
    thread_id: 'main',
    events: [{ kind: 'assistant_message', text: 'ready' }],
    prev_seq: 1,
    has_older: false,
    live: [],
  })
})
