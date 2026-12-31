import { AgentConfig, type MessageT } from '@talos-app/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DriveController } from '../../src/features/drive/controller.ts'
import { createVoiceQueue, LOAD_TIMEOUT_MS } from '../../src/features/drive/queue.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'

class Audio extends EventTarget {
  src = ''
  currentTime = 0
  duration = Number.NaN
  paused = true
  playbackRate = 1
  defaultPlaybackRate = 1
  load() {}
  removeAttribute(name: string) {
    if (name === 'src') this.src = ''
  }
  play() {
    if (this.src.includes('hang')) return new Promise<void>(() => {})
    this.paused = false
    this.dispatchEvent(new Event('play'))
    return Promise.resolve()
  }
  pause() {
    this.paused = true
    this.dispatchEvent(new Event('pause'))
  }
}

describe('controller', () => {
  const NOW = Date.parse('2026-10-28T16:00:00.000Z')
  let n = 0
  const id = () => `m_01JBF3V7Q8K2M4N6P8R0S2T4${String(n++).padStart(2, '0')}`

  type Timer = { fn: () => void; at: number; h: number }
  function setup(opts: { cards?: boolean; remote?: boolean } = {}) {
    const client: FakeClient = createFakeClient({ now: () => NOW })
    if (!opts.cards) client.store.setState((s) => ({ ...s, cards: [] }))
    const timers: Timer[] = []
    let clock = 0
    let h = 0
    const spoken: string[] = []
    const offCalls: number[] = []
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
        cancel: () => {},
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
        return { ok: true }
      },
      fallbackEnabled: () => true,
      loadThread: () => null,
      saveThread: () => {},
    })
    // This device is the one driving (its tap turns driving on), unless a test says otherwise.
    if (!opts.remote) drive.claim()
    drive.watch()
    const advance = (ms: number) => {
      clock += ms
      for (const t of [...timers].filter((x) => x.at <= clock)) {
        timers.splice(timers.indexOf(t), 1)
        t.fn()
      }
    }
    const drivingOn = (main = 'general') =>
      client.store.setState((s) => ({
        config: AgentConfig.parse({
          ...s.config,
          default_thread: main,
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
    return { client, drive, queue, spoken, offCalls, advance, drivingOn, push, audio }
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
    it('only the main chat plays by default, and its clip cancels its own phone voice', async () => {
      const t = setup()
      t.drivingOn('inbox')
      await t.queue.unlock()
      const textId = id()
      t.push({ thread_id: 'inbox', id: textId, text: 'Done.' })
      t.push({ text: 'Elsewhere.' })
      t.push({ kind: 'file', attachments: [voiceAtt('other')], reply_to: textId })
      expect(t.queue.store.getState().current).toBeNull()
      expect(t.drive.store.getState().line).toBe('Done.')
      t.push({ thread_id: 'inbox', kind: 'file', attachments: [voiceAtt('main')], reply_to: textId })
      await Promise.resolve()
      expect(t.audio.src).toBe('/media/main')
      t.queue.skip()
      t.advance(30_000)
      expect(t.spoken).toEqual([])
    })

    it('switching chats stops the old one and plays the new one; a missing chat is main until it is back', async () => {
      const t = setup()
      t.drivingOn('inbox')
      await t.queue.unlock()
      const before = id()
      t.push({ id: before, text: 'Before the switch.' })
      t.push({ thread_id: 'inbox', kind: 'file', attachments: [voiceAtt('old')] })
      t.push({ thread_id: 'inbox', text: 'Still waiting.' })
      expect(t.audio.paused).toBe(false)
      t.drive.selectThread('general')
      expect(t.audio.paused).toBe(true)
      expect(t.queue.store.getState().current).toBeNull()
      t.push({ kind: 'file', reply_to: before, attachments: [voiceAtt('late')] })
      expect(t.audio.src).toBe('/media/late')
      await Promise.resolve()
      t.queue.skip()
      t.push({ text: 'Here.' })
      t.push({ thread_id: 'inbox', text: 'Which one?', choices: ['First', 'Last'] })
      t.advance(30_000)
      expect(t.spoken).toEqual(['Another chat needs you.', 'Here.'])
      const { threads } = t.client.store.getState()
      t.client.store.setState({ threads: threads.filter((x) => x.id !== 'general') })
      expect(t.drive.store.getState().thread).toBe('inbox')
      t.client.store.setState({ threads })
      expect(t.drive.store.getState().thread).toBe('general')
    })

    it('a pending card is counted and spoken once, never approved', () => {
      const t = setup({ cards: true })
      t.drivingOn('inbox')
      expect(t.client.store.getState().cards.some((c) => c.state === 'pending')).toBe(true)
      expect(t.drive.store.getState().cardsWaiting).toBe(1)
      t.client.store.setState((s) => ({ lastSeq: s.lastSeq + 1 }))
      expect(t.spoken).toEqual(['Another chat needs you.'])
      expect(t.client.sent.filter((f) => f.type === 'card.resolve')).toEqual([])
    })

    it('another device is the one driving: replies are shown, never read or played here', async () => {
      const t = setup({ remote: true, cards: true })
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

      it('when the link comes back, driving is turned off once, not in a loop', async () => {
        const t = setup()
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
    })
  })
})

describe('voice queue', () => {
  afterEach(() => {
    vi.useRealTimers()
  })
  const item = (id: string) => ({ id, url: `/media/${id}`, durationMs: 3000 })

  it('a clip whose download hangs is given up after LOAD_TIMEOUT_MS and the next reply plays', async () => {
    const audio = new Audio()
    const failed: Array<{ id: string; started: boolean }> = []
    const q = createVoiceQueue({
      audio: audio as unknown as HTMLAudioElement,
      speed: () => 1,
      onFail: (i, info) => failed.push({ id: i.id, started: info.started }),
    })
    await q.unlock()
    vi.useFakeTimers()
    q.enqueue(item('hang1'))
    q.enqueue(item('good'))
    expect(q.store.getState().loading).toBe(true)
    await vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS - 100)
    expect(failed).toEqual([])
    await vi.advanceTimersByTimeAsync(200)
    expect(failed).toEqual([{ id: 'hang1', started: false }])
    expect(audio.src).toBe('/media/good')
    expect(q.store.getState().playing).toBe(true)
    expect(q.store.getState().loading).toBe(false)
  })
})
