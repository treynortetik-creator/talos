// @vitest-environment jsdom
// Read aloud in the app (the Listen button on an agent message): it is mounted in the real message row, it asks the Mac with
// ids only, it never talks over Drive or another clip, it says so when the browser refuses sound, a late file does
// not start playing after the owner was told it failed, and sign-out stops it. The audio element is a stub (no sound anywhere);
// the fake client is the in-memory one with a scripted Mac behind `speak`.
import { type AttachmentRefT, type MessageT, newId, SPEAK_PARTIAL_POLL_MS } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { __resetAudioForTests, audioElement, getAudioState } from '../../src/features/threads/audioPlayer.ts'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { NOW_PLAYING_TITLE, READY_HINT, resetSpeak, speakKey, speakView } from '../../src/features/threads/speak.ts'
import { ClientProvider, type TalosClient, TalosClientError } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import type { SpeakAnswer } from '../../src/lib/v2Client.ts'

const SECRET = 'sk-live-TOP-SECRET'
const FENCE = '```'

const agentMsg = (over: Partial<MessageT> = {}): MessageT =>
  ({
    id: newId('m'),
    thread_id: 'general',
    author: 'agent',
    kind: 'text',
    text: 'The report is finished and saved in your notes.',
    format: 'markdown',
    created_at: '2026-10-28T15:00:00.000Z',
    ...over,
  }) as MessageT

const ref = (): AttachmentRefT =>
  ({
    media_id: newId('md'),
    kind: 'audio',
    role: 'voice_reply',
    mime: 'audio/mp4',
    name: 'read-aloud.m4a',
    size: 3,
    sha256: 'a'.repeat(64),
  }) as AttachmentRefT

type Script = SpeakAnswer | Error | (() => SpeakAnswer | Promise<SpeakAnswer>)
/** A client whose Mac answers the scripted answers in order (the last repeats). */
function rig(script: Script[]) {
  const base = createFakeClient()
  const calls: Array<{ messageId: string; threadId: string; fresh: boolean }> = []
  const listeners = new Map<string, Set<(f: Record<string, unknown>) => void>>()
  const fetched: string[] = []
  let i = 0
  const client = {
    ...base,
    fetchMedia: (id: string) => void fetched.push(id),
    onFrame: (type: string, l: (f: Record<string, unknown>) => void) => {
      const set = listeners.get(type) ?? new Set()
      set.add(l)
      listeners.set(type, set)
      return () => void set.delete(l)
    },
    speak: {
      async request(a: { messageId: string; threadId: string; fresh: boolean }) {
        calls.push(a)
        const step = script[Math.min(i++, script.length - 1)] as Script
        if (step instanceof Error) throw step
        return typeof step === 'function' ? step() : step
      },
    },
  } as unknown as TalosClient
  return {
    client,
    base,
    calls,
    fetched,
    emit: (type: string, f: Record<string, unknown>) =>
      act(() => {
        for (const l of [...(listeners.get(type) ?? [])]) l(f)
      }),
    listenerCount: (type: string) => listeners.get(type)?.size ?? 0,
  }
}

function mount(client: TalosClient, m: MessageT) {
  return render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <MessageView message={m} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />
      </MemoryRouter>
    </ClientProvider>,
  )
}

let plays = 0
let playImpl: () => Promise<void>
beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  __resetAudioForTests()
  resetSpeak()
  history.pushState({}, '', '/')
  plays = 0
  playImpl = () => Promise.resolve()
  // `paused` is honest: false from play() to pause(). A start that left it true would read as a play() that did not take.
  const going = new WeakSet<HTMLMediaElement>()
  vi.spyOn(HTMLMediaElement.prototype, 'paused', 'get').mockImplementation(function (this: HTMLMediaElement) {
    return !going.has(this)
  })
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
    plays++
    going.add(this)
    this.dispatchEvent(new Event('play'))
    const answer = playImpl()
    if (going.has(this)) this.dispatchEvent(new Event('playing'))
    return answer
  })
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
    going.delete(this)
    this.dispatchEvent(new Event('pause'))
  })
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  resetSpeak()
  __resetAudioForTests()
  vi.useRealTimers()
  vi.restoreAllMocks()
  setPlatform(webPlatform)
  localStorage.clear()
})

const listen = () => screen.getByTestId('speak')
const tap = async () => {
  await act(async () => {
    fireEvent.click(listen())
  })
}
const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

describe('the button is in the real message row', () => {
  it('an agent message with text has Listen; the owner’s own message and a text-less row do not', () => {
    const { client } = rig([{ state: 'working' }])
    mount(client, agentMsg())
    expect(listen().getAttribute('aria-label')).toBe('Listen to this message')
    cleanup()
    mount(client, agentMsg({ author: 'owner' }))
    expect(screen.queryByTestId('speak')).toBeNull()
    cleanup()
    mount(client, agentMsg({ text: undefined }))
    expect(screen.queryByTestId('speak')).toBeNull()
  })
})

describe('a tap', () => {
  it('asks with ids only (never the text), then polls with fresh=false, then plays on ready', async () => {
    const m = agentMsg({ text: `${FENCE}\nexport TOKEN=${SECRET}\n${FENCE}\nAll done, the deploy passed.` })
    const r = rig([
      { state: 'working', waitS: 30 },
      { state: 'ready', media: ref(), chars: 25, totalChars: 25, truncated: false },
    ])
    mount(r.client, m)
    await tap()
    expect(listen().getAttribute('data-state')).toBe('loading')
    expect(r.calls).toEqual([{ messageId: m.id, threadId: 'general', fresh: true }])
    expect(JSON.stringify(r.calls)).not.toContain(SECRET)
    expect(plays).toBe(0) // nothing plays before the audio exists
    await tick(1600)
    expect(r.calls.map((c) => c.fresh)).toEqual([true, false])
    expect(plays).toBe(1)
    const loaded = getAudioState()
    expect(loaded.item?.key).toBe(speakKey(m.id))
    // the lock screen never carries message text
    expect(loaded.item?.title).toBe(NOW_PLAYING_TITLE)
    expect(JSON.stringify(loaded.item)).not.toContain(SECRET)
    expect(JSON.stringify(loaded.item)).not.toContain('deploy')
  })

  // the owner's iPhone: the voice was made, iOS took the first start back before a sound, and the button said Resume
  it('is enough when iOS pauses the start before any sound: loading until it sounds, a tap meanwhile stops it for good', async () => {
    const takenBack = async () => audioElement().pause()
    for (const stopped of [false, true]) {
      const r = rig([
        { state: 'working', waitS: 30 },
        { state: 'ready', media: ref() },
      ])
      mount(r.client, agentMsg())
      plays = 0
      playImpl = takenBack
      await tap()
      expect(listen().getAttribute('data-state')).toBe('loading')
      await tick(600)
      expect(plays).toBe(1)
      expect(listen().getAttribute('data-state')).toBe('loading')
      if (stopped) await tap()
      playImpl = () => Promise.resolve()
      await tick(5000)
      expect(plays).toBe(stopped ? 1 : 2)
      expect(listen().getAttribute('data-state')).toBe(stopped ? 'paused' : 'playing')
      cleanup()
      __resetAudioForTests()
    }
  })

  it('headphones pulled out while the Mac makes the voice: it does not start by itself', async () => {
    let lose = () => {}
    const onInterruption = (h: (e: { phase: 'routeLost' }) => void) => {
      lose = () => h({ phase: 'routeLost' })
    }
    setPlatform({ ...webPlatform, audioSession: { ...webPlatform.audioSession, onInterruption } })
    const m = agentMsg()
    const ready: SpeakAnswer = { state: 'ready', media: ref() }
    mount(rig([{ state: 'working', waitS: 30 }, ready]).client, m)
    await tap()
    lose()
    await tick(1600)
    expect(plays).toBe(0)
    expect(speakView(m.id).hint).toBe(READY_HINT)
  })

  it('a failure from the Mac, a refusal and an unknown answer all show words, never silence', async () => {
    const m = agentMsg()
    const failed = rig([{ state: 'failed', reason: 'tts_failed', message: 'The voice command failed.' }])
    mount(failed.client, m)
    await tap()
    expect(screen.getByRole('alert').textContent).toContain('voice command failed')
    expect(listen().getAttribute('aria-label')).toBe('Try again to this message')
    cleanup()
    resetSpeak()
    const offline = rig([new TalosClientError('mac_offline', 'x')])
    mount(offline.client, m)
    await tap()
    expect(screen.getByRole('alert').textContent).toMatch(/offline or didn't answer/)
    cleanup()
    resetSpeak()
    // the Mac's own words for a reason this app does not know
    const odd = rig([{ state: 'failed', reason: 'from_the_future', message: 'Quota used up.' }])
    mount(odd.client, m)
    await tap()
    expect(screen.getByRole('alert').textContent).toBe('Quota used up.')
  })
})

describe('a Mac with no voice (#2365)', () => {
  // what a Mac on 0.1.43 really answers: its words are not for a phone
  const noVoice: SpeakAnswer = {
    state: 'failed',
    reason: 'no_tts',
    message:
      'Your Mac has no voice set up yet. Set TALOS_APP_TTS_CMD in bridge.env to a text-to-speech command (a JSON list, see docs/SETUP.md) and restart Talos.',
  }

  it('says so in plain words with one way on, to Settings > Voice, and no Try again', async () => {
    const r = rig([noVoice])
    mount(r.client, agentMsg())
    await tap()
    expect(screen.getByRole('alert').textContent).toBe('Your Mac has no voice yet.')
    expect(document.body.textContent).not.toMatch(/TALOS_APP|bridge\.env|JSON/)
    expect(screen.queryByTestId('speak')).toBeNull()
    expect(screen.queryByText('Try again')).toBeNull()
    const link = screen.getByRole('link', { name: 'Set up a voice' })
    expect(link.getAttribute('href')).toBe('/settings/notifications-voice?section=voice')
    expect(link.className).toContain('min-h-11')
    // the row's other actions hide until hover under a mouse; this one is the way on, so it stays
    expect(link.className).not.toMatch(/(^| )opacity-0( |$)/)
  })
})

describe('the speaker may have changed hands while the Mac worked', () => {
  const script = (): Script[] => [
    { state: 'working', waitS: 100 },
    { state: 'ready', media: ref() },
  ]

  it('he left the screen he tapped on: nothing plays (no message on screen could stop it), and Listen is ready', async () => {
    history.pushState({}, '', '/t/general')
    const r = rig(script())
    mount(r.client, agentMsg())
    await tap()
    history.pushState({}, '', '/threads') // another screen, same page
    await tick(1600)
    expect(plays).toBe(0)
    expect(getAudioState().item).toBeNull()
    expect(screen.getByTestId('speak-status').textContent).toBe(READY_HINT)
  })
})

describe('sign-out reaches a tap that is still waiting', () => {
  it('clearLocalData stops the asking, forgets notes, and a late ready plays nothing', async () => {
    let release: (a: SpeakAnswer) => void = () => {}
    const r = rig([{ state: 'working', waitS: 100 }, () => new Promise<SpeakAnswer>((res) => (release = res))])
    const m = agentMsg()
    mount(r.client, m)
    await tap()
    await tick(1600) // the second ask is now in flight
    expect(r.calls).toHaveLength(2)
    await act(async () => {
      await clearLocalData(createMemoryStorage())
    })
    expect(speakView(m.id)).toEqual({ status: 'idle' })
    await act(async () => release({ state: 'ready', media: ref() }))
    await tick(5000)
    expect(plays).toBe(0)
    expect(getAudioState().item).toBeNull()
    expect(r.calls).toHaveLength(2) // no further asks
  })
})

// A long message in pieces: the first piece plays as soon as the Mac lists it, the next ones are added to the same player item and
// played back to back in the SAME <audio> element, the player waits (loading) at the end of what is made and goes on by itself.
const piece = (seconds: number): AttachmentRefT => ({ ...ref(), duration_ms: seconds * 1000 }) as AttachmentRefT
const partial = (parts: AttachmentRefT[]): SpeakAnswer => ({ state: 'partial', parts, waitS: 600 })
const ready = (parts: AttachmentRefT[]): SpeakAnswer => ({ state: 'ready', media: ref(), parts })
const srcOf = () => audioElement().getAttribute('src') ?? ''
/** The element plays its piece to the end (the browser's pause, then ended). */
const end = () =>
  act(() => {
    audioElement().pause()
    audioElement().dispatchEvent(new Event('ended'))
  })

describe('a long message plays piece after piece in one element', () => {
  it('plays the first piece at once, asks again soon while partial, and goes on to each new piece in order', async () => {
    const [p1, p2, p3] = [piece(4), piece(5), piece(6)]
    const m = agentMsg()
    const r = rig([partial([p1]), partial([p1, p2]), ready([p1, p2, p3])])
    mount(r.client, m)
    const el = audioElement()
    await tap()
    expect(plays).toBe(1)
    expect(srcOf()).toContain((p1 as AttachmentRefT).media_id)
    expect(listen().getAttribute('data-state')).toBe('playing')
    // the next ask comes after the partial wait, not the usual 1.5 s
    await tick(SPEAK_PARTIAL_POLL_MS - 1)
    expect(r.calls).toHaveLength(1)
    await tick(1)
    expect(r.calls).toHaveLength(2)
    expect(getAudioState().item?.parts?.map((p) => p.mediaId)).toEqual([p1, p2].map((p) => p.media_id))
    expect(getAudioState().duration).toBe(9) // what is known so far
    await end()
    expect(audioElement()).toBe(el) // the same element (iOS lets it go on without a tap)
    expect(srcOf()).toContain(p2.media_id)
    expect(plays).toBe(2)
    await tick(SPEAK_PARTIAL_POLL_MS)
    expect(r.calls).toHaveLength(3)
    expect(getAudioState().item?.partsDone).toBe(true)
    expect(getAudioState().duration).toBe(15) // the whole length, fixed once done
    await end()
    expect(srcOf()).toContain(p3.media_id)
    await end()
    expect(getAudioState().item).toBeNull() // heard to the end
    expect(plays).toBe(3)
    await tick(5000)
    expect(r.calls).toHaveLength(3) // done: no more asking
  })

  it('at the end of what is made it waits (loading), then goes on by itself when the next piece comes', async () => {
    const [p1, p2] = [piece(4), piece(4)]
    const r = rig([partial([p1]), partial([p1]), ready([p1, p2])])
    mount(r.client, agentMsg())
    await tap()
    await end() // piece 1 heard before piece 2 exists
    const st = getAudioState()
    expect(st.buffering).toBe(true)
    expect(st.playing).toBe(true) // still wanted: the button offers Pause, not Listen
    expect(listen().getAttribute('data-state')).toBe('playing')
    expect(plays).toBe(1)
    await tick(SPEAK_PARTIAL_POLL_MS) // partial [p1] again: still waiting
    expect(plays).toBe(1)
    await tick(SPEAK_PARTIAL_POLL_MS) // ready with p2
    expect(srcOf()).toContain(p2.media_id)
    expect(plays).toBe(2)
    expect(getAudioState().buffering).toBe(false)
  })

  it('a failure after the first piece: what was made plays out and the owner is told the rest is not coming', async () => {
    const p1 = piece(4)
    const r = rig([
      partial([p1]),
      { state: 'failed', reason: 'tts_failed', message: "Your Mac couldn't make the audio." },
    ])
    mount(r.client, agentMsg())
    await tap()
    await tick(SPEAK_PARTIAL_POLL_MS)
    expect(screen.getByRole('alert').textContent).toContain('Only the start of the message was read')
    expect(srcOf()).toContain(p1.media_id) // still playing what was made
    await end()
    expect(getAudioState().item).toBeNull() // nothing to wait for: it ends, never sits loading
  })
})
