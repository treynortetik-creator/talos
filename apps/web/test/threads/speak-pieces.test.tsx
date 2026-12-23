// @vitest-environment jsdom
// Read aloud of a long message in pieces (speak.ts + audioPlayer.ts): the first piece plays as soon as the Mac lists it, the
// next ones are added to the same player item and played back to back in the SAME <audio> element, the player waits (loading)
// at the end of what is made and goes on by itself, position and seeking are over the whole message, a failure mid-way says so
// while what was made plays out, and the answer parser keeps old and odd frames working. The audio element is a stub.
import { type AttachmentRefT, type MessageT, newId, SPEAK_PARTIAL_POLL_MS } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetAudioForTests, audioElement, getAudioState } from '../../src/features/threads/audioPlayer.ts'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { resetSpeak } from '../../src/features/threads/speak.ts'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'
import type { SpeakAnswer } from '../../src/lib/v2Client.ts'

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
    return playImpl()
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
