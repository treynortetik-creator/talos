// WP-V3: what /drive does with incoming replies: queue voice, fall back to the phone's voice after 20 s, count cards.
import { AgentConfig, type MessageT } from '@talos-app/protocol'
import { beforeEach, describe, expect, it } from 'vitest'
import { DriveController } from '../../src/features/drive/controller.ts'
import { createVoiceQueue } from '../../src/features/drive/queue.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'

const NOW = Date.parse('2026-10-28T16:00:00.000Z')
let n = 0
const id = () => `m_01JBF3V7Q8K2M4N6P8R0S2T4${String(n++).padStart(2, '0')}`

class Audio extends EventTarget {
  src = ''
  currentTime = 0
  duration = Number.NaN
  paused = true
  playbackRate = 1
  defaultPlaybackRate = 1
  failNext = false
  failAlways = false
  /** A clip's play() is refused (no audio permission): the queue shows Play. */
  refuse = false
  load() {}
  play() {
    if (this.refuse && !this.src.startsWith('data:')) return Promise.reject(new DOMException('no', 'NotAllowedError'))
    if ((this.failNext || (this.failAlways && this.src.includes('bad'))) && !this.src.startsWith('data:')) {
      this.failNext = false
      return Promise.reject(new DOMException('bad clip', 'NotSupportedError'))
    }
    this.paused = false
    this.dispatchEvent(new Event('play'))
    return Promise.resolve()
  }
  pause() {
    this.paused = true
    this.dispatchEvent(new Event('pause'))
  }
}

type Timer = { fn: () => void; at: number; h: number }
function setup(
  opts: {
    fallback?: boolean
    cards?: boolean
    heard?: { seq: number; until: number }
    remote?: boolean
    offFails?: number
    /** turnOff waits (and then fails) until the test lets it go: a try that is in flight. */
    hold?: boolean
  } = {},
) {
  const client: FakeClient = createFakeClient({ now: () => NOW })
  if (!opts.cards) client.store.setState((s) => ({ ...s, cards: [] }))
  const timers: Timer[] = []
  let clock = 0
  let h = 0
  const spoken: string[] = []
  const offCalls: number[] = []
  const held: Array<() => void> = []
  let cancelCount = 0
  const audio = new Audio()
  let drive!: DriveController
  const queue = createVoiceQueue({
    audio: audio as unknown as HTMLAudioElement,
    speed: () => 1,
    onStart: (i) => drive.onClipStart(i),
    onFail: (i) => drive.onClipFail(i),
  })
  drive = new DriveController({
    client,
    queue,
    speech: {
      speak: (t) => void spoken.push(t),
      cancel: () => {
        cancelCount += 1
      },
    },
    persist: {
      loadHeard: () => opts.heard ?? null,
      saveHeard: () => {},
      loadTouch: () => null,
      saveTouch: () => {},
    },
    setTimeout: (fn, ms) => {
      timers.push({ fn, at: clock + ms, h: ++h })
      return h
    },
    clearTimeout: (x) => {
      const i = timers.findIndex((t) => t.h === x)
      if (i >= 0) timers.splice(i, 1)
    },
    turnOff: async () => {
      offCalls.push(1)
      if (opts.hold) await new Promise<void>((r) => held.push(r))
      return { ok: offCalls.length > (opts.offFails ?? 0) }
    },
    fallbackEnabled: () => opts.fallback ?? true,
    loadThread: () => 'general',
    saveThread: () => {},
  })
  // This device is the one driving (its tap turns driving on), unless a test says otherwise.
  if (!opts.remote) drive.claim()
  const advance = (ms: number) => {
    clock += ms
    for (const t of [...timers].filter((x) => x.at <= clock)) {
      timers.splice(timers.indexOf(t), 1)
      t.fn()
    }
  }
  const drivingOn = () =>
    client.store.setState((s) => ({
      ...s,
      config: AgentConfig.parse({
        ...s.config,
        voice_notes: { ...s.config?.voice_notes, driving_until: new Date(NOW + 3600_000).toISOString() },
      }),
    }))
  const push = (m: Partial<MessageT>) =>
    client.store.setState((s) => {
      const msg = {
        id: id(),
        thread_id: 'general',
        author: 'agent',
        kind: 'text',
        format: 'plain',
        attachments: [],
        via: 'app',
        created_at: new Date(NOW).toISOString(),
        ...m,
      } as MessageT
      return { ...s, messages: { ...s.messages, [msg.thread_id]: [...(s.messages[msg.thread_id] ?? []), msg] } }
    })
  return {
    client,
    drive,
    queue,
    spoken,
    store: () => drive.store.getState(),
    held,
    offCalls,
    cancels: () => cancelCount,
    advance,
    drivingOn,
    push,
    audio,
  }
}
const voiceAtt = (mediaId: string) => ({
  media_id: mediaId,
  kind: 'audio' as const,
  role: 'voice_reply' as const,
  mime: 'audio/ogg',
  name: 'reply.ogg',
  size: 10,
  sha256: 'a'.repeat(64),
  duration_ms: 3000,
})

describe('DriveController', () => {
  beforeEach(() => {
    n = 0
  })

  it('a voice follow-up from any thread is queued, and cancels the 20 s fallback for its text', async () => {
    const t = setup()
    t.drive.watch()
    t.drivingOn()
    await t.queue.unlock()
    const textId = id()
    t.push({ id: textId, text: 'Done. Three sections.' })
    t.advance(10_000)
    t.push({
      thread_id: 'inbox',
      kind: 'voice_note',
      attachments: [voiceAtt('md_01JBF3V7Q8K2M4N6P8R0S2T4AA')],
      reply_to: textId,
    })
    t.advance(30_000)
    expect(t.spoken).toEqual([])
    expect(t.queue.store.getState().current?.url).toBe('/media/md_01JBF3V7Q8K2M4N6P8R0S2T4AA')
  })

  it('no voice within 20 s: the phone reads the plain text aloud', () => {
    const t = setup()
    t.drive.watch()
    t.drivingOn()
    t.push({ text: '**Done.** See `x.ts`.' })
    t.advance(19_000)
    expect(t.spoken).toEqual([])
    t.advance(2_000)
    expect(t.spoken).toEqual(['Done. See x.ts.'])
  })

  it('a pending card is counted and spoken once, never approved', () => {
    const t = setup({ cards: true })
    t.drive.watch()
    t.drivingOn()
    expect(t.client.store.getState().cards.some((c) => c.state === 'pending')).toBe(true)
    expect(t.drive.store.getState().cardsWaiting).toBe(1)
    t.client.store.setState((s) => ({ ...s, lastSeq: s.lastSeq + 1 }))
    t.client.store.setState((s) => ({ ...s, lastSeq: s.lastSeq + 1 }))
    expect(t.spoken.filter((x) => /is waiting for an approval/.test(x))).toHaveLength(1)
    expect(t.client.sent.filter((f) => f.type === 'card.resolve')).toEqual([])
  })

  it('turning driving off clears the queue and the timers', () => {
    const t = setup()
    t.drive.watch()
    t.drivingOn()
    t.push({ text: 'hello' })
    t.client.store.setState((s) => ({
      ...s,
      config: s.config ? { ...s.config, voice_notes: { ...s.config.voice_notes, driving_until: null } } : s.config,
    }))
    t.advance(60_000)
    expect(t.spoken).toEqual([])
  })

  it('history with a seq at or below the one seen at activation is never spoken', () => {
    const t = setup()
    t.drive.watch()
    t.drivingOn()
    t.push({ seq: 0, text: 'Old reply.', created_at: '2026-10-20T15:00:00.000Z' })
    t.advance(60_000)
    expect(t.spoken).toEqual([])
  })

  it('a clip that fails is skipped with a spoken note, and its text is still read by the phone', async () => {
    const t = setup()
    t.drive.watch()
    t.drivingOn()
    await t.queue.unlock()
    const textId = id()
    t.push({ id: textId, text: 'Reply text.' })
    t.audio.failAlways = true
    t.push({ kind: 'voice_note', attachments: [voiceAtt('md_bad_AE')], reply_to: textId })
    await new Promise((r) => setTimeout(r, 400))
    t.advance(2_000)
    expect(t.spoken.some((x) => /Couldn't play that reply/.test(x))).toBe(true)
    t.advance(21_000)
    expect(t.spoken).toContain('Reply text.')
  })

  it('another device is the one driving: replies are shown, never read or played here', async () => {
    const t = setup({ remote: true, cards: true })
    t.drive.watch()
    t.drivingOn()
    await t.queue.unlock()
    const textId = id()
    t.push({ id: textId, text: 'Not for this device.' })
    t.push({ kind: 'voice_note', attachments: [voiceAtt('md_01JBF3V7Q8K2M4N6P8R0S2T4AF')], reply_to: textId })
    t.advance(30_000)
    expect(t.spoken).toEqual([])
    expect(t.queue.store.getState().current).toBeNull()
    expect(t.drive.isLocal()).toBe(false)
    expect(t.drive.store.getState().line).toBe('')
  })

  describe('Exit that could not turn driving off', () => {
    const offline = (t: ReturnType<typeof setup>) =>
      t.client.store.setState((s) => ({ ...s, connection: 'offline' as const }))
    const online = (t: ReturnType<typeof setup>) =>
      t.client.store.setState((s) => ({ ...s, connection: 'online' as const }))

    it('this device stops reading new replies aloud, and driving stays as the relay says', () => {
      const t = setup()
      t.drive.watch()
      t.drivingOn()
      offline(t)
      t.drive.release()
      expect(t.drive.isLocal()).toBe(false)
      t.push({ seq: 99, text: 'a new reply' })
      t.advance(25_000)
      expect(t.spoken).toEqual([])
      expect(t.client.store.getState().config?.voice_notes.driving_until).not.toBeNull()
    })

    it('when the link comes back, driving is turned off once, not in a loop', async () => {
      const t = setup()
      t.drive.watch()
      t.drivingOn()
      offline(t)
      t.drive.release()
      expect(t.offCalls).toHaveLength(0)
      online(t)
      t.advance(0)
      await Promise.resolve()
      expect(t.offCalls).toHaveLength(1)
      t.push({ seq: 99, text: 'x' }) // more state changes while online
      t.push({ seq: 100, text: 'y' })
      expect(t.offCalls).toHaveLength(1)
    })

    // A failure while the link stays up (a relay 5xx): retried 3 times, at 5 s, 15 s and 45 s, then the owner is told.
    const flush = async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve()
    }
    const exitWhileOnline = (t: ReturnType<typeof setup>) => {
      t.drive.watch()
      t.drivingOn()
      t.drive.release() // the exit's own try failed; the link is up
    }

    it('when every try fails the notice says driving is still on, after exactly 3 tries', async () => {
      const t = setup({ offFails: 99 })
      exitWhileOnline(t)
      for (const ms of [5_000, 15_000, 45_000]) {
        expect(t.store().offNotice).toBe('retrying')
        t.advance(ms)
        await flush()
      }
      expect(t.offCalls).toHaveLength(3)
      expect(t.store().offNotice).toBe('stuck')
      t.advance(600_000)
      await flush()
      expect(t.offCalls).toHaveLength(3) // never a loop
    })
  })
})
