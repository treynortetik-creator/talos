import { AgentConfig, DRIVING_DEFAULT_MS, type MessageT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DriveController } from '../../src/features/drive/controller.ts'
import { DriveOffNotice } from '../../src/features/drive/DriveOffNotice.tsx'
import { DRIVING_FAILED, setDriving } from '../../src/features/drive/driving.ts'
import { DriveScreen } from '../../src/features/drive/index.tsx'
import { getDrive } from '../../src/features/drive/instance.ts'
import { createVoiceQueue, LOAD_TIMEOUT_MS } from '../../src/features/drive/queue.ts'
import { ANNOUNCER_ID } from '../../src/lib/announce.ts'
import { ClientProvider, TalosClientError } from '../../src/lib/client.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'
import { setup } from '../cards/helpers.tsx'

const Where = () => <div data-testid="where">{useLocation().pathname}</div>

// WP-V3: what /drive does with incoming replies: queue voice, fall back to the phone's voice after 20 s, count cards.
describe('controller', () => {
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
})

// WP-V3: the driving toggle (V4.1): one signed config.patch, one retry on config_conflict, then a plain message.
describe('driving', () => {
  const NOW = Date.parse('2026-10-28T16:00:00.000Z')

  describe('setDriving', () => {
    it('on: patches driving_until to now + 2 h; off patches null', async () => {
      const c = createFakeClient({ now: () => NOW })
      expect(await setDriving(c, true, { now: NOW, retryDelayMs: 0 })).toEqual({ ok: true })
      expect(c.store.getState().config?.voice_notes.driving_until).toBe(
        new Date(NOW + DRIVING_DEFAULT_MS).toISOString(),
      )
      expect(await setDriving(c, false, { now: NOW, retryDelayMs: 0 })).toEqual({ ok: true })
      expect(c.store.getState().config?.voice_notes.driving_until).toBeNull()
      const patches = c.sent.filter((f) => f.type === 'config.patch')
      expect(patches).toHaveLength(2)
      expect(patches[1]?.patch).toEqual({ voice_notes: { driving_until: null } })
    })
  })
})

// The /drive screen at a glance (#2383): a paused reply says so with its time, Play is the one filled button, and at the
// largest text size the words grow while the round buttons stay round.
describe('drive screen look', () => {
  afterEach(() => {
    cleanup()
    setPlatform(webPlatform)
  })

  /** The real screen, controller and queue; only the audio element's play and pause (absent in jsdom) are played by hand. */
  function mount({ driving = true } = {}) {
    setPlatform({ ...webPlatform, wakeLock: { acquire: async () => () => {} } })
    const client = setup()
    if (driving)
      client.store.setState((s) => ({
        ...s,
        config: s.config && {
          ...s.config,
          voice_notes: { ...s.config.voice_notes, driving_until: new Date(Date.now() + 3_600_000).toISOString() },
        },
      }))
    const { queue, audio } = getDrive(client)
    let paused = true
    let refuse = false
    let at = 0
    let ended = false
    let length = 40
    Object.defineProperties(audio, {
      paused: { configurable: true, get: () => paused },
      duration: { configurable: true, get: () => length },
      ended: { configurable: true, get: () => ended },
      currentTime: {
        configurable: true,
        get: () => at,
        set: (v: number) => {
          at = v
        },
      },
    })
    audio.load = () => {}
    audio.play = async () => {
      if (refuse) throw new DOMException('no', 'NotAllowedError')
      paused = false
      audio.dispatchEvent(new Event('play'))
    }
    audio.pause = () => {
      paused = true
      audio.dispatchEvent(new Event('pause'))
    }
    render(
      <MemoryRouter>
        <ClientProvider client={client}>
          <DriveScreen />
        </ClientProvider>
      </MemoryRouter>,
    )
    return {
      queue,
      audio,
      refuseNextPlay: () => {
        refuse = true
      },
      enqueue: (id: string) => act(async () => queue.enqueue({ id, url: `/media/${id}`, durationMs: 40_000 })),
      /** A clip whose length nobody knows: none sent along, and the element says Infinity. */
      enqueueUnknownLength: (id: string) => {
        length = Number.POSITIVE_INFINITY
        return act(async () => queue.enqueue({ id, url: `/media/${id}` }))
      },
      /** What the browser does at the end of a clip: `ended` is true, then pause, then ended. */
      pauseAtEnd: () =>
        act(async () => {
          ended = true
          audio.pause()
        }),
      unlock: () => act(async () => queue.unlock()),
      playTo: (s: number) =>
        act(async () => {
          at = s
          audio.dispatchEvent(new Event('timeupdate'))
        }),
    }
  }

  const status = () => screen.getByTestId('drive-status').textContent
  const button = (name: string | RegExp) => screen.getByRole('button', { name })
  const press = (name: string) => act(async () => void fireEvent.click(button(name)))

  describe('the status line (TL09)', () => {
    it('says Ready only when nothing is loaded, and Paused with the time while a reply is half heard', async () => {
      const d = mount()
      await d.unlock()
      expect(status()).toBe('Ready')
      await d.enqueue('m1')
      await d.playTo(12)
      expect(status()).toBe('Speaking… 0:12 / 0:40')
      await press('Pause')
      expect(status()).toBe('Paused 0:12 / 0:40')
      await press('Back 10 seconds')
      expect(status()).toBe('Paused 0:02 / 0:40')
      await press('Back 10 seconds')
      expect(status()).toBe('Paused 0:00 / 0:40')
      await press('Play')
      expect(status()).toBe('Speaking… 0:00 / 0:40')
      await press('Pause')
      await press('Next reply')
      expect(status()).toBe('Ready')
    })

    it('says Paused when the phone itself stops a reply half way (a call), not only after a tap', async () => {
      const d = mount()
      await d.unlock()
      await d.enqueue('m1')
      await d.playTo(12)
      await act(async () => d.audio.pause())
      expect(status()).toBe('Paused 0:12 / 0:40')
    })
  })

  describe('the round buttons (TL10, TL13)', () => {})

  describe('the words (TL13)', () => {})
})

// Exit on /drive always leaves. With the Mac or the connection gone the driving-off patch fails; on the iPhone Home Screen app
// there is no back button, so a screen that stays put would trap the owner. The failure is said aloud (assertive) instead.
describe('exit offline', () => {
  afterEach(() => {
    cleanup()
    setPlatform(webPlatform)
  })

  describe('/drive Exit when driving cannot be turned off', () => {
    it('still goes home, and says the failure', async () => {
      setPlatform({ ...webPlatform, wakeLock: { acquire: async () => () => {} } })
      const client = setup()
      client.store.setState((s) => ({
        ...s,
        config: s.config && {
          ...s.config,
          voice_notes: { ...s.config.voice_notes, driving_until: new Date(Date.now() + 3_600_000).toISOString() },
        },
      }))
      client.patchConfig = async () => {
        throw new TalosClientError('mac_offline')
      }
      render(
        <MemoryRouter initialEntries={['/drive']}>
          <ClientProvider client={client}>
            <Where />
            <DriveOffNotice />
            <Routes>
              <Route path="/drive" element={<DriveScreen />} />
              <Route path="/" element={<div>home</div>} />
            </Routes>
          </ClientProvider>
        </MemoryRouter>,
      )
      await act(async () => {
        await userEvent.click(screen.getByRole('button', { name: 'Exit' }))
      })
      expect(screen.getByTestId('where').textContent).toBe('/')
      const said = document.getElementById(ANNOUNCER_ID)?.textContent ?? ''
      expect(said).toContain(DRIVING_FAILED.slice(0, 20))
      // and this phone stops being the one that reads replies aloud, though driving is still on at the relay
      expect(getDrive(client).controller.isLocal()).toBe(false)
      expect(client.store.getState().config?.voice_notes.driving_until).not.toBeNull()
    })
  })
})

// WP-V3: the voice-reply FIFO behind /drive (docs/V2-FEATURES.md V4.1): one audio element, saved speed, holds.
describe('queue', () => {
  class FakeAudio extends EventTarget {
    src = ''
    currentTime = 0
    duration = Number.NaN
    paused = true
    playbackRate = 1
    defaultPlaybackRate = 1
    rejectNext = false
    failNext = false
    failAlways = false
    /** play() never settles for a src containing "hang" (a download that never answers). */
    load() {}
    removeAttribute(name: string) {
      if (name === 'src') this.src = ''
    }
    plays: string[] = []
    play(): Promise<void> {
      if (this.src.includes('hang')) {
        this.paused = false
        this.dispatchEvent(new Event('play'))
        return new Promise(() => {})
      }
      if ((this.failNext || (this.failAlways && this.src.includes('bad'))) && !this.src.startsWith('data:')) {
        this.failNext = false
        return Promise.reject(new DOMException('bad', 'NotSupportedError'))
      }
      if (this.rejectNext) {
        this.rejectNext = false
        return Promise.reject(new DOMException('blocked', 'NotAllowedError'))
      }
      this.paused = false
      this.plays.push(this.src)
      this.dispatchEvent(new Event('play'))
      return Promise.resolve()
    }
    pause(): void {
      this.paused = true
      this.dispatchEvent(new Event('pause'))
    }
    end(): void {
      this.paused = true
      this.dispatchEvent(new Event('ended'))
    }
  }

  const item = (id: string) => ({ id, url: `/media/${id}`, durationMs: 3000 })
  const mk = (speed = 1) => {
    const audio = new FakeAudio()
    const q = createVoiceQueue({ audio: audio as unknown as HTMLAudioElement, speed: () => speed })
    return { audio, q }
  }
  const tick = () => new Promise((r) => setTimeout(r, 0))
  // The quiet retry of a failed clip waits RETRY_CLIP_MS (300) in the queue; a fake clock jumps past it (400) instead of sleeping.
  const PAST_RETRY_MS = 400

  describe('voice queue', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    it('plays replies first-in first-out, one at a time', async () => {
      const { audio, q } = mk()
      await q.unlock()
      q.enqueue(item('a'))
      q.enqueue(item('b'))
      await tick()
      expect(audio.src).toBe('/media/a')
      expect(q.store.getState().pending.map((i) => i.id)).toEqual(['b'])
      audio.end()
      await tick()
      expect(audio.src).toBe('/media/b')
      audio.end()
      await tick()
      expect(q.store.getState().current).toBeNull()
      expect(q.store.getState().playing).toBe(false)
    })

    it('back stops at the start of the reply', async () => {
      const { audio, q } = mk()
      await q.unlock()
      q.enqueue(item('a'))
      await tick()
      audio.currentTime = 4
      q.back(10)
      expect(audio.currentTime).toBe(0)
    })

    it('waits for a tap when audio was never unlocked, then plays on toggle', async () => {
      const { audio, q } = mk()
      q.enqueue(item('a'))
      await tick()
      expect(audio.plays).toEqual([])
      expect(q.store.getState().current?.id).toBe('a')
      expect(q.store.getState().playing).toBe(false)
      q.toggle()
      await tick()
      expect(audio.src).toBe('/media/a')
      expect(q.store.getState().playing).toBe(true)
    })

    it('a refused play() keeps the reply and asks for a tap', async () => {
      const { audio, q } = mk()
      await q.unlock()
      audio.rejectNext = true
      q.enqueue(item('a'))
      await tick()
      const s = q.store.getState()
      expect(s.blocked).toBe(true)
      expect(s.current?.id).toBe('a')
      expect(s.playing).toBe(false)
      q.toggle()
      await tick()
      expect(q.store.getState().playing).toBe(true)
    })

    it('a clip that cannot play is skipped, reported once, and the next reply plays', async () => {
      const audio = new FakeAudio()
      const failed: string[] = []
      const q = createVoiceQueue({
        audio: audio as unknown as HTMLAudioElement,
        speed: () => 1,
        onFail: (i) => failed.push(i.id),
      })
      await q.unlock()
      audio.failAlways = true
      vi.useFakeTimers()
      q.enqueue(item('bad'))
      q.enqueue(item('good'))
      await vi.advanceTimersByTimeAsync(PAST_RETRY_MS)
      expect(failed).toEqual(['bad'])
      expect(audio.src).toBe('/media/good')
      expect(q.store.getState().playing).toBe(true)
    })

    describe('bounded waits (re-check RC1/RC2)', () => {
      afterEach(() => {
        vi.useRealTimers()
      })

      it('a clip whose download hangs is given up after LOAD_TIMEOUT_MS and the next reply plays', async () => {
        const audio = new FakeAudio()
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
  })
})
