import { b64urlEncode } from '@talos-app/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { INPUT_ACK_MS } from '../../src/features/terminal/remote/input.ts'
import { handOver, ShellRun, takeOver } from '../../src/features/terminal/remote/runOnMac.ts'
import { HEARTBEAT_MS, TermSession, type TermView } from '../../src/features/terminal/remote/session.ts'
import { maybeWords, notSentWords } from '../../src/features/terminal/remote/words.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'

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
    it('a Mac that answers a type open with tier view takes no typing either', async () => {
      client.fakeTerm.answerTier = 'view'
      await session.start('main', 'type')
      await flush()
      expect(view()).toMatchObject({ phase: 'watching', tier: 'view' })
      expect(session.type(enc.encode('x'))).toBe(false)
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

  describe('drawing and the credit', () => {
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
  })

  describe('keeping it alive, and ending it', () => {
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
