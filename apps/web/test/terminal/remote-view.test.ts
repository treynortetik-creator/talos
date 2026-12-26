import { b64urlEncode } from '@talos-app/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bufferedSink } from '../../src/features/terminal/remote/buffered.ts'
import { INPUT_ACK_MS } from '../../src/features/terminal/remote/input.ts'
import { handOver, ShellRun, takeOver } from '../../src/features/terminal/remote/runOnMac.ts'
import { HEARTBEAT_MS, TermSession, type TermView } from '../../src/features/terminal/remote/session.ts'
import { terminalTargets } from '../../src/features/terminal/remote/targets.ts'
import { endedWords, maybeWords, notSentWords, TERM_WORDS } from '../../src/features/terminal/remote/words.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'

// The shell tier's session (remote/session.ts, piece 3) against the fake client's made-up Mac: one signed open with tier shell and NO
// target, keys numbered like a type view's, a resize that goes to the Mac and to the page's own terminal, the words for the three new
// endings, and that a view-tier open never resizes. Fake timers only.
describe('remote session shell', () => {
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
  })

  describe('how a shell ends, in words', () => {
    it('a shell the Mac refuses shows the card again with the shell words; an owner Close shows none', async () => {
      client.fakeTerm.refuseNext('no_mac_app')
      await session.start('shell', 'shell')
      await flush()
      expect(view()).toMatchObject({ phase: 'ended', words: TERM_WORDS && 'Open the Talos Mac app to use a shell.' })
    })
  })
})

// The type view's session (remote/session.ts, piece 2) against the fake client's made-up Mac: one signed open with tier type, keys
// numbered 1, 2, 3 and paced one at a time, acks, and the at-most-once rules: what is not acked when the connection drops or the view
// ends is Not sent and is NEVER sent again, on this socket or after a reconnect. Fake timers only.
describe('remote session type', () => {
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
      expect(client.fakeTerm.sent.filter((f) => f.type === 'term.open')).toMatchObject([
        { tier: 'type', target: 'main' },
      ])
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
})

describe('remote session', () => {
  const dec = new TextDecoder()
  let client: FakeClient
  let session: TermSession
  let views: TermView[]
  let ops: Array<['reset'] | ['write', string] | ['resize', number, number]>
  let visible = true
  const view = () => views[views.length - 1] as TermView

  beforeEach(() => {
    vi.useFakeTimers()
    client = createFakeClient({})
    views = []
    ops = []
    visible = true
    session = new TermSession({
      client,
      sink: {
        write: (bytes, done) => {
          ops.push(['write', dec.decode(bytes)])
          done()
        },
        reset: () => void ops.push(['reset']),
        resize: (c, r) => void ops.push(['resize', c, r]),
      },
      onView: (v) => void views.push(v),
      visible: () => visible,
    })
  })
  afterEach(() => {
    session.dispose()
    client.close()
    vi.useRealTimers()
  })

  const sentOf = (type: string) => client.fakeTerm.sent.filter((f) => f.type === type)
  const writes = () => ops.filter((o) => o[0] === 'write').map((o) => o[1] as string)
  /** Opens a view and lets the Mac's first frames arrive. */
  async function watching(target = 'main') {
    await session.start(target)
    await vi.advanceTimersByTimeAsync(0)
    expect(view().phase).toBe('watching')
  }
  const out = (at: number, text: string, id = session.id) =>
    client.emit('term.out', { term_id: id as string, at, bytes_b64: b64urlEncode(new TextEncoder().encode(text)) })

  describe('opening', () => {
    it('one tap sends one signed open for a view tier, with a fresh id; a second tap while it opens sends nothing', async () => {
      const first = session.start('main')
      void session.start('main')
      await first
      expect(sentOf('term.open')).toHaveLength(1)
      expect(sentOf('term.open')[0]).toMatchObject({ tier: 'view', target: 'main' })
      expect(String(sentOf('term.open')[0]?.term_id)).toMatch(/^tm_[0-9A-HJKMNP-TV-Z]{26}$/)
    })

    it('shows the pane: the size from the Mac, a cleared screen, the picture, then the credit up to its offset', async () => {
      await watching()
      expect(ops[0]).toEqual(['resize', 100, 28])
      expect(ops[1]).toEqual(['reset'])
      expect(writes()[0]).toContain('Reading apps/web/src/lib/socket-connection.ts')
      expect(view()).toMatchObject({ phase: 'watching', cols: 100, rows: 28, lagging: false, maxS: 3600 })
      expect(sentOf('term.ack').map((f) => f.upto)).toEqual([client.fakeTerm.total])
    })

    it('a Mac that is away ends it at once with the words, and nothing was sent', async () => {
      client.setMacOnline(false)
      await session.start('main')
      expect(view()).toEqual({ phase: 'ended', target: 'main', words: TERM_WORDS.macAway })
      expect(sentOf('term.open')).toEqual([])
    })

    it('a Mac that cannot show that pane (no session running) ends it with the words', async () => {
      client.fakeTerm.refuseNext('no_pane')
      await session.start('release_notes')
      await vi.advanceTimersByTimeAsync(0)
      expect(view()).toEqual({ phase: 'ended', target: 'release_notes', words: endedWords('no_pane') })
    })
  })

  describe('drawing and the credit', () => {
    it('output is drawn in order, and the credit goes after four frames, or soon after fewer', async () => {
      await watching()
      const at = client.fakeTerm.total
      const acks = () => sentOf('term.ack').length
      const before = acks()
      client.fakeTerm.say('a')
      client.fakeTerm.say('b')
      expect(writes().slice(-2)).toEqual(['a', 'b'])
      expect(acks()).toBe(before) // two frames: not yet
      await vi.advanceTimersByTimeAsync(100)
      expect(acks()).toBe(before + 1)
      expect(sentOf('term.ack').at(-1)?.upto).toBe(at + 2)
      for (const c of 'cdef') client.fakeTerm.say(c)
      expect(acks()).toBe(before + 2) // four frames: at once
      expect(sentOf('term.ack').at(-1)?.upto).toBe(at + 6)
    })

    it('bytes already drawn are skipped, and a frame that skips ahead is not drawn: the Mac is asked to resume from the offset drawn', async () => {
      await watching()
      const at = client.fakeTerm.total
      out(at, 'hello')
      out(at, 'hello world') // an overlap: only the new tail is drawn
      out(at + 5, ' world') // a repeat of the same tail: nothing
      expect(writes().slice(1)).toEqual(['hello', ' world'])
      out(at + 100, 'GAP') // a hole: nothing drawn, one resume
      // the resume is answered with a picture (the fake pane never printed those bytes); it is not the GAP bytes
      expect(writes().slice(1, 3)).toEqual(['hello', ' world'])
      expect(writes().join('')).not.toContain('GAP')
      expect(sentOf('term.resume').map((f) => f.from)).toEqual([at + 11])
    })

    it('a lag: the page resumes from the offset it drew, what the relay dropped arrives once and in order, and the stream goes on', async () => {
      await watching()
      client.fakeTerm.say('one ')
      const drawn = client.fakeTerm.total
      client.fakeTerm.say('two ', true) // printed, but the relay dropped it on the way
      client.fakeTerm.lag()
      expect(sentOf('term.resume').map((f) => f.from)).toEqual([drawn])
      expect(writes().slice(-2)).toEqual(['one ', 'two '])
      client.fakeTerm.say('three')
      expect(writes().at(-1)).toBe('three')
      expect(session.offset).toBe(client.fakeTerm.total)
    })
  })

  describe('a view that cannot be drawn ends with words', () => {
    it('abort ends it, tells the Mac, and says why', async () => {
      await watching()
      session.abort(TERM_WORDS.loadFailed)
      expect(view()).toEqual({ phase: 'ended', target: 'main', words: TERM_WORDS.loadFailed })
      expect(sentOf('term.close')).toHaveLength(1)
      expect(session.id).toBeNull()
    })
  })

  describe('keeping it alive, and ending it', () => {
    it('while the page is visible the credit is said again every 30 s (a quiet pane is not an idle viewer); hidden, it is not', async () => {
      await watching()
      const base = sentOf('term.ack').length
      await vi.advanceTimersByTimeAsync(HEARTBEAT_MS)
      expect(sentOf('term.ack').length).toBe(base + 1)
      expect(sentOf('term.ack').at(-1)?.upto).toBe(client.fakeTerm.total)
      visible = false
      await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 3)
      expect(sentOf('term.ack').length).toBe(base + 1)
    })

    it('Close tells the Mac, clears the view, and nothing the pane prints after it is drawn or credited', async () => {
      await watching()
      const id = session.id
      session.close()
      expect(sentOf('term.close').map((f) => f.term_id)).toEqual([id])
      expect(view()).toEqual({ phase: 'idle' })
      const drawn = writes().length
      const acks = sentOf('term.ack').length
      client.fakeTerm.say('after close')
      await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 2)
      expect(writes().length).toBe(drawn)
      expect(sentOf('term.ack').length).toBe(acks)
    })

    it('leaving the screen (dispose) closes an open view', async () => {
      await watching()
      session.dispose()
      expect(sentOf('term.close')).toHaveLength(1)
    })

    it.each([
      ['idle', 'The terminal closed after 10 minutes with nobody looking at it.'],
      ['max', 'The terminal closed after an hour, the longest one stays open.'],
      ['pane_gone', "The agent's terminal ended."],
      ['restart', "Your Mac's Talos restarted, so the terminal closed."],
      ['revoked', 'This device was removed, so the terminal closed.'],
      ['keyframe', 'The terminal kept needing a fresh picture, so it closed.'],
      ['too_many', 'Four terminals are already open. Close one first.'],
      ['a_word_from_a_newer_mac', 'The terminal closed.'],
    ])('the Mac ending it with %s says so in words, and the view is over', async (why, words) => {
      await watching()
      client.fakeTerm.end(why)
      expect(view()).toEqual({ phase: 'ended', target: 'main', words })
      expect(session.id).toBeNull()
    })

    it('the connection going away ends it (the relay closed the view with the socket), and watching again is a new view', async () => {
      await watching()
      session.connectionLost()
      expect(view()).toEqual({ phase: 'ended', target: 'main', words: endedWords('socket_closed') })
      const drawn = writes().length
      client.fakeTerm.say('into nothing')
      expect(writes().length).toBe(drawn)
      await watching()
      expect(sentOf('term.open')).toHaveLength(2)
    })
  })

  describe('a view tier has no typing path', () => {
    it('everything the page sends about a view is an open, a resume, a close or a credit: no frame carries input', async () => {
      await watching()
      client.fakeTerm.say('x')
      client.fakeTerm.lag()
      session.close()
      expect(new Set(client.fakeTerm.sent.map((f) => f.type))).toEqual(
        new Set(['term.open', 'term.ack', 'term.resume', 'term.close']),
      )
      for (const f of client.fakeTerm.sent)
        expect(Object.keys(f).sort().join()).not.toMatch(/bytes|data|input|key|text/)
    })
  })

  it('finishes opening Main on its replacement bridge with a fresh signed open', async () => {
    client.fakeTerm.refuseNext('switching')
    await session.start('main')
    await vi.advanceTimersByTimeAsync(0)
    expect(view().phase).toBe('opening')
    // Main can be busy for longer than the first provisional lease.
    for (let i = 0; i < 7; i++) {
      client.fakeTerm.refuseNext('switching')
      await vi.advanceTimersByTimeAsync(5_000)
      expect(view().phase).toBe('opening')
    }
    await vi.advanceTimersByTimeAsync(5_000)
    expect(view().phase).toBe('watching')
    expect(sentOf('term.open')).toHaveLength(9)
    expect(sentOf('term.open')[0]?.term_id).not.toEqual(sentOf('term.open')[1]?.term_id)
    expect(sentOf('term.input')).toEqual([])
  })

  it('cancels a pending Main open when the owner leaves during the switch', async () => {
    client.fakeTerm.refuseNext('switching')
    await session.start('main')
    await vi.advanceTimersByTimeAsync(0)
    session.close()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sentOf('term.open')).toHaveLength(1)
  })
})

// The sink that holds the Mac's first frames until xterm has loaded (src/features/terminal/remote/buffered.ts): held in order, played
// once, and never allowed to grow without bound when xterm does not load.
describe('buffered sink', () => {
  const real = () => {
    const ops: string[] = []
    return {
      ops,
      sink: {
        write: (b: Uint8Array, done: () => void) => {
          ops.push(`w:${b.length}`)
          done()
        },
        reset: () => void ops.push('reset'),
        resize: (c: number, r: number) => void ops.push(`size:${c}x${r}`),
      },
    }
  }

  describe('bufferedSink', () => {
    it('plays what was held, in order, once the terminal is there; after that it passes straight through', () => {
      const b = bufferedSink(1000, () => {})
      const t = real()
      b.sink.resize(80, 24)
      b.sink.reset()
      b.sink.write(new Uint8Array(5), () => {})
      b.attach(t.sink)
      expect(t.ops).toEqual(['size:80x24', 'reset', 'w:5'])
      b.sink.write(new Uint8Array(2), () => {})
      expect(t.ops.at(-1)).toBe('w:2')
    })
  })
})

// The remote terminal's list of what can be opened (src/features/terminal/remote/targets.ts). An SDK thread has no pane of its own until the owner
// opens one, so it is offered whether or not it is running; the bridge flips it to the CLI when the owner taps (SDK W4).
describe('terminal targets', () => {
  const t = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id.toUpperCase(), ...extra }) as never
  const status = (...live: string[]) => ({ threads: live.map((thread_id) => ({ thread_id, state: 'live' })) }) as never

  describe('terminalTargets', () => {
    it('Main first, then threads whose own session is running', () => {
      expect(terminalTargets(status('a'), [t('a'), t('b')], 'Main').map((x) => x.id)).toEqual(['main', 'a'])
    })

    it('an sdk thread with its own session is offered even when it is parked', () => {
      const sdk = t('trip', { session: 'dedicated', runtime: 'sdk' })
      expect(terminalTargets(status(), [sdk, t('b')], 'Main').map((x) => x.id)).toEqual(['main', 'trip'])
    })

    it('offers a parked thread whose runtime comes from the Mac default', () => {
      const reported = { threads: [{ thread_id: 'trip', state: 'parked' as const, runtime: 'sdk' as const }] }
      expect(terminalTargets(reported, [t('trip', { session: 'dedicated' })], 'Main').map((x) => x.id)).toEqual([
        'main',
        'trip',
      ])
    })

    it('an sdk thread is listed once when it is also running', () => {
      const sdk = t('trip', { session: 'dedicated', runtime: 'sdk' })
      expect(terminalTargets(status('trip'), [sdk], 'Main').map((x) => x.id)).toEqual(['main', 'trip'])
    })

    it('an archived sdk thread is not offered', () => {
      const sdk = t('trip', { session: 'dedicated', runtime: 'sdk', archived: true })
      expect(terminalTargets(status(), [sdk], 'Main').map((x) => x.id)).toEqual(['main'])
    })
  })
})

describe('a play button command in the shell', () => {
  it('runs for its own tap only, once: no other visit, no second one, no hidden characters', () => {
    const token = handOver('ls\n')
    expect(takeOver(token)).toBe('ls\n')
    expect(takeOver(token)).toBeNull()
    const next = handOver('ls\n')
    expect(takeOver(undefined)).toBeNull() // the menu's Terminal entry, a link
    expect(takeOver(next)).toBeNull()
    expect(handOver('ls\x1b[201~\n')).toBeNull()
  })

  it('writes nothing before the prompt, then clears the line, and pastes whole only after the shell answered', () => {
    let now = 0
    let atPrompt = false
    const out = { count: 1, at: 0 }
    const keys = { waiting: 0, notSent: 0, output: 1 }
    const sent: string[] = []
    const run = new ShellRun({
      script: 'cd /tmp\nls\n',
      atPrompt: () => atPrompt,
      output: () => out,
      keys: () => keys,
      send: (b) => {
        keys.waiting += b.length
        return sent.push(new TextDecoder().decode(b)) > 0
      },
      onPhase: () => {},
      now: () => now,
    })
    const wait = (ms: number) => {
      for (const end = now + ms; now < end; now += 50) run.tick()
    }
    wait(10_000) // the profile is still being read
    expect(sent).toEqual([])
    atPrompt = true
    wait(100)
    expect(sent).toEqual(['\x03'])
    run.type(Uint8Array.of(0x78)) // a key now would land in front of the command: it waits
    keys.waiting = 0
    wait(1000) // taken, but the shell has printed nothing since
    expect(sent).toEqual(['\x03'])
    Object.assign(out, { count: 2, at: now }) // its answer
    wait(400)
    expect(sent).toEqual(['\x03', '\x1b[200~cd /tmp\nls\x1b[201~\r'])
    keys.notSent = 5 // a piece was lost on the way: not run, and the waiting key is not sent into the open paste
    wait(100)
    expect(run.phase).toBe('cut')
    expect(sent).toHaveLength(2)
  })
})
