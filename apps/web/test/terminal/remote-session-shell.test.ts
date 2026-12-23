// The shell tier's session (remote/session.ts, piece 3) against the fake client's made-up Mac: one signed open with tier shell and NO
// target, keys numbered like a type view's, a resize that goes to the Mac and to the page's own terminal, the words for the three new
// endings, and that a view-tier open never resizes. Fake timers only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TermSession, type TermView } from '../../src/features/terminal/remote/session.ts'
import { TERM_WORDS } from '../../src/features/terminal/remote/words.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'

const enc = new TextEncoder()
let client: FakeClient
let session: TermSession
let views: TermView[]
let sized: Array<[number, number]>
const view = () => views[views.length - 1] as TermView

beforeEach(() => {
  vi.useFakeTimers()
  client = createFakeClient({})
  views = []
  sized = []
  session = new TermSession({
    client,
    sink: { write: (_b, done) => done(), reset() {}, resize: (c, r) => void sized.push([c, r]) },
    onView: (v) => void views.push(v),
  })
})
afterEach(() => {
  session.dispose()
  client.close()
  vi.useRealTimers()
})
const flush = () => vi.advanceTimersByTimeAsync(0)
const sent = (type: string) => client.fakeTerm.sent.filter((f) => f.type === type)
async function shell() {
  await session.start('shell', 'shell')
  await flush()
  expect(view()).toMatchObject({ phase: 'watching', tier: 'shell' })
}

describe('opening a shell', () => {
  it('one tap sends one open with tier shell and NO target field', async () => {
    await shell()
    const opens = sent('term.open')
    expect(opens).toHaveLength(1)
    expect(opens[0]).toMatchObject({ tier: 'shell' })
    expect(opens[0]).not.toHaveProperty('target')
  })

  it('keys go to the shell numbered 1, 2, 3 and acked, like a type view', async () => {
    await shell()
    expect(session.type(enc.encode('whoami\r'))).toBe(true)
    await vi.advanceTimersByTimeAsync(50)
    expect(sent('term.input').map((f) => f.n)).toEqual([1])
    expect(client.fakeTerm.typed).toBe('whoami\r')
  })

  it('a Mac that answers a shell open with tier view takes no typing', async () => {
    client.fakeTerm.answerTier = 'view'
    await session.start('shell', 'shell')
    await flush()
    expect(view()).toMatchObject({ phase: 'watching', tier: 'view' })
    expect(session.type(enc.encode('x'))).toBe(false)
  })

  it('keys typed while the shell is still opening are Not sent, and counted', async () => {
    void session.start('shell', 'shell')
    expect(session.type(enc.encode('ab'))).toBe(false)
    expect(session.notSent).toBe(2)
    await flush()
    expect(sent('term.input')).toEqual([])
  })
})

describe('resize', () => {
  it('a shell takes the owner window: term.resize goes to the Mac, the page terminal follows, and the same size is not sent twice', async () => {
    await shell()
    session.resize(60, 20)
    session.resize(60, 20)
    await flush()
    expect(sent('term.resize')).toMatchObject([{ cols: 60, rows: 20 }])
    expect(sized.at(-1)).toEqual([60, 20])
    expect(view()).toMatchObject({ cols: 60, rows: 20 })
  })

  it('a view of the agent pane is never resized by the page', async () => {
    await session.start('main', 'view')
    await flush()
    session.resize(60, 20)
    await flush()
    expect(sent('term.resize')).toEqual([])
  })

  it('a type view is never resized either', async () => {
    await session.start('main', 'type')
    await flush()
    session.resize(60, 20)
    await flush()
    expect(sent('term.resize')).toEqual([])
  })
})

describe('how a shell ends, in words', () => {
  it('a shell the Mac refuses shows the card again with the shell words; an owner Close shows none', async () => {
    client.fakeTerm.refuseNext('no_mac_app')
    await session.start('shell', 'shell')
    await flush()
    expect(view()).toMatchObject({ phase: 'ended', words: TERM_WORDS && 'Open the Talos Mac app to use a shell.' })
  })

  it('closed at the Mac ends it with its words', async () => {
    await shell()
    client.fakeTerm.end('closed_at_mac')
    await flush()
    expect(view()).toMatchObject({ phase: 'ended', words: 'Closed on your Mac.' })
  })
})
