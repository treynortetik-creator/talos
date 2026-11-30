// The type view's session (remote/session.ts, piece 2) against the fake client's made-up Mac: one signed open with tier type, keys
// numbered 1, 2, 3 and paced one at a time, acks, and the at-most-once rules: what is not acked when the connection drops or the view
// ends is Not sent and is NEVER sent again, on this socket or after a reconnect. Fake timers only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { INPUT_ACK_MS } from '../../src/features/terminal/remote/input.ts'
import { TermSession, type TermView } from '../../src/features/terminal/remote/session.ts'
import { endedWords, maybeWords, notSentWords, TERM_WORDS } from '../../src/features/terminal/remote/words.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'

const enc = new TextEncoder()
let client: FakeClient
let session: TermSession
let views: TermView[]
const view = () => views[views.length - 1] as TermView

beforeEach(() => {
  vi.useFakeTimers()
  client = createFakeClient({})
  views = []
  session = new TermSession({
    client,
    sink: { write: (_b, done) => done(), reset() {}, resize() {} },
    onView: (v) => void views.push(v),
  })
})
afterEach(() => {
  session.dispose()
  client.close()
  vi.useRealTimers()
})
const flush = () => vi.advanceTimersByTimeAsync(0)
const inputs = () => client.fakeTerm.sent.filter((f) => f.type === 'term.input')
async function typing(target = 'main') {
  await session.start(target, 'type')
  await flush()
  expect(view()).toMatchObject({ phase: 'watching', tier: 'type' })
}

describe('opening a type view', () => {
  it('one tap sends one signed open with tier type; the view is a type view', async () => {
    await typing()
    expect(client.fakeTerm.sent.filter((f) => f.type === 'term.open')).toMatchObject([{ tier: 'type', target: 'main' }])
  })

  it('a view-tier open takes no typing: type() is false and nothing is sent', async () => {
    await session.start('main', 'view')
    await flush()
    expect(session.type(enc.encode('x'))).toBe(false)
    expect(inputs()).toEqual([])
  })

  it('a Mac that answers a type open with tier view takes no typing either', async () => {
    client.fakeTerm.answerTier = 'view'
    await session.start('main', 'type')
    await flush()
    expect(view()).toMatchObject({ phase: 'watching', tier: 'view' })
    expect(session.type(enc.encode('x'))).toBe(false)
  })
})

describe('keys typed while the view is still opening', () => {
  it('are not sent, and are counted as Not sent (never dropped silently)', async () => {
    const counts: number[] = []
    session.dispose()
    session = new TermSession({
      client,
      sink: { write: (_b, done) => done(), reset() {}, resize() {} },
      onView: (v) => void views.push(v),
      onInput: (s) => void counts.push(s.notSent),
    })
    const opening = session.start('main', 'type')
    expect(view()).toMatchObject({ phase: 'opening' })
    expect(session.type(enc.encode('ls'))).toBe(false)
    expect(session.type(enc.encode('\x1b[A'))).toBe(false)
    expect(session.notSent).toBe(3) // two characters and one key
    expect(counts.at(-1)).toBe(3)
    await opening
    await flush()
    expect(inputs()).toEqual([])
    expect(view()).toMatchObject({ phase: 'watching', tier: 'type' })
    expect(session.notSent).toBe(3) // still said, until a key goes through
    session.type(enc.encode('a'))
    await flush()
    await flush()
    expect(session.notSent).toBe(0)
    expect(client.fakeTerm.typed).toBe('a')
  })
})

describe('keys are numbered, paced and acked', () => {
  it('n = 1, 2, 3 in order, one frame at a time; the pane receives exactly what was typed', async () => {
    await typing()
    for (const ch of 'ls') session.type(enc.encode(ch))
    session.type(enc.encode('\r'))
    await flush()
    await flush()
    await flush()
    expect(inputs().map((f) => f.n)).toEqual([1, 2])
    expect(client.fakeTerm.typed).toBe('ls\r')
  })

  it('a frame an error names (the relay or the Mac refused it) ends the view: it may have landed, so no n is reused and nothing more is typed', async () => {
    await typing()
    session.type(enc.encode('a'))
    await flush()
    client.fakeTerm.failNextInput()
    session.type(enc.encode('bc'))
    await flush()
    await flush()
    expect(view()).toMatchObject({ phase: 'ended' })
    expect((view() as { words: string }).words).toContain(TERM_WORDS.outOfStep)
    expect((view() as { words: string }).words).toContain(maybeWords(2) as string)
    expect(session.type(enc.encode('d'))).toBe(false)
    expect(client.fakeTerm.typed).toBe('a')
    expect(inputs().map((f) => f.n)).toEqual([1, 2])
  })
})

describe('a rate limit is not the end of the view', () => {
  it('rate_limited: the view goes on, the key is Not sent (the relay never forwarded it), and the next key goes at the same n', async () => {
    const states: Array<{ rateLimited: boolean; notSent: number }> = []
    session.dispose()
    session = new TermSession({
      client,
      sink: { write: (_b, done) => done(), reset() {}, resize() {} },
      onView: (v) => void views.push(v),
      onInput: (s) => void states.push(s),
    })
    await typing()
    session.type(enc.encode('a'))
    await flush()
    await flush()
    client.fakeTerm.failNextInput('rate_limited')
    session.type(enc.encode('bc'))
    await flush()
    await flush()
    expect(view()).toMatchObject({ phase: 'watching', tier: 'type' })
    expect(states.at(-1)).toMatchObject({ rateLimited: true, notSent: 2 })
    session.type(enc.encode('d'))
    await flush()
    await flush()
    expect(client.fakeTerm.typed).toBe('ad')
    expect(inputs().map((f) => f.n)).toEqual([1, 2, 2])
    expect(states.at(-1)).toMatchObject({ rateLimited: false, notSent: 0 })
    expect(TERM_WORDS.tooFast).toBe('Typing too fast for the connection. Slow down a little.')
  })
})

describe('never re-sent', () => {
  it('the connection drops with a key unacked: the view ends, it is Not sent, and a reconnect sends nothing', async () => {
    await typing()
    client.fakeTerm.holdAcks = true
    session.type(enc.encode('secret'))
    session.type(enc.encode('more'))
    await flush()
    expect(inputs().length).toBe(1)
    session.connectionLost()
    expect(view()).toMatchObject({ phase: 'ended' })
    // the frame in flight may have reached the pane; the key waiting behind it never left the page
    expect((view() as { words: string }).words).toContain(maybeWords(6) as string)
    expect((view() as { words: string }).words).toContain(notSentWords(4) as string)
    await vi.advanceTimersByTimeAsync(10 * INPUT_ACK_MS)
    expect(inputs().length).toBe(1) // never again, on any timer, after any reconnect
    client.fakeTerm.holdAcks = false
    expect(client.fakeTerm.typed).toBe('secret') // the Mac got the first frame once; the key waiting behind it never went
    expect(session.type(enc.encode('x'))).toBe(false)
  })

  it('a late ack after the end changes nothing and sends nothing', async () => {
    await typing()
    client.fakeTerm.holdAcks = true
    session.type(enc.encode('ab'))
    await flush()
    session.close()
    client.emit('term.input_ack', { term_id: 'tm_01HXTEST000000000000000001', n: 1 })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(inputs().length).toBe(1)
  })

  it('a Mac that never acks: after 15 s the view closes with words, and the key is Not sent, never sent again', async () => {
    await typing()
    client.fakeTerm.holdAcks = true
    session.type(enc.encode('abc'))
    await flush()
    await vi.advanceTimersByTimeAsync(INPUT_ACK_MS)
    expect(view()).toMatchObject({ phase: 'ended' })
    expect((view() as { words: string }).words).toContain(TERM_WORDS.stalled)
    expect((view() as { words: string }).words).toContain(maybeWords(3) as string)
    await vi.advanceTimersByTimeAsync(10 * INPUT_ACK_MS)
    expect(inputs().length).toBe(1)
  })

  it('the owner closing the view drops what was waiting; nothing is sent after the close', async () => {
    await typing()
    client.fakeTerm.holdAcks = true
    session.type(enc.encode('a'))
    session.type(enc.encode('b'))
    await flush()
    session.close()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(inputs().map((f) => f.n)).toEqual([1])
    expect(view()).toEqual({ phase: 'idle' })
  })
})

describe('nothing typed is kept', () => {
  it('the view and input state hold counts only: no text anywhere in what the screen is given', async () => {
    const states: unknown[] = []
    session.dispose()
    session = new TermSession({
      client,
      sink: { write: (_b, done) => done(), reset() {}, resize() {} },
      onView: (v) => void views.push(v),
      onInput: (s) => void states.push(s),
    })
    await typing()
    client.fakeTerm.holdAcks = true
    session.type(enc.encode('canary-31d7'))
    await flush()
    session.connectionLost()
    expect(JSON.stringify([views, states])).not.toContain('canary')
    expect(JSON.stringify([views, states])).not.toContain(btoa('canary'))
  })
})

describe('why a typing view can close', () => {
  it('input_failed says a tmux menu may be the cause and what to do', () => {
    const w = endedWords('input_failed') as string
    expect(w).toContain('tmux menu')
    expect(w).toContain('close that on the Mac')
  })
})
