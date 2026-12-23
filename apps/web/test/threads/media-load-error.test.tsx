// #1926: what the app says, and whether it asks the Mac, for every answer the relay can give about a file that did not load.
import { type AttachmentRefT, newId } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AttachmentView } from '../../src/features/threads/Attachments.tsx'
import { __resetAudioForTests } from '../../src/features/threads/audioPlayer.ts'
import { ImageViewer } from '../../src/features/threads/ImageViewer.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

/** Longer than one question to the relay plus the pause after it, shorter than the wait for the Mac. */
const ROUND_MS = 11_000
const BLAMES = /Mac|gone|no longer|asleep|offline/i

type Answer = number | 'reject' | 'hang'
let answer: Answer
let heads = 0

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  __resetAudioForTests()
  answer = 200
  heads = 0
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => {
    heads++
    if (answer === 'reject') return Promise.reject(new TypeError('Failed to fetch'))
    if (answer === 'hang')
      return new Promise((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
      )
    return Promise.resolve(new Response(null, { status: answer }))
  })
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
    this.dispatchEvent(new Event('play'))
    return Promise.resolve()
  })
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
    this.dispatchEvent(new Event('pause'))
  })
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  __resetAudioForTests()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const wait = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

const SURFACES = [
  { name: 'image card', prefix: 'media', kind: 'image', mime: 'image/heic', file: 'IMG_2041.heic' },
  { name: 'voice note', prefix: 'media', kind: 'voice_note', mime: 'audio/webm', file: 'note.webm' },
  { name: 'full-screen viewer', prefix: 'viewer', kind: 'image', mime: 'image/heic', file: 'IMG_2041.heic' },
] as const

function mount(s: (typeof SURFACES)[number], messageId = newId('m'), mediaId = newId('md')) {
  const asked: string[] = []
  const client = Object.assign(createFakeClient(), { fetchMedia: (id: string) => void asked.push(id) })
  const att: AttachmentRefT = {
    media_id: mediaId,
    kind: s.kind,
    role: 'attachment',
    mime: s.mime,
    name: s.file,
    size: 2048,
    sha256: 'a'.repeat(64),
  }
  const r = render(
    <ClientProvider client={client}>
      {s.prefix === 'viewer' ? (
        <ImageViewer att={att} onClose={() => {}} />
      ) : (
        <AttachmentView att={att} message={{ id: messageId, thread_id: 'general' } as never} onOpenImage={() => {}} />
      )}
    </ClientProvider>,
  )
  const el = () =>
    s.kind === 'image' ? screen.queryByAltText(s.file) : document.querySelector<HTMLElement>('audio[data-probe]')
  const fail = async (ms = 0) => {
    fireEvent.error(el() as HTMLElement)
    await wait(ms)
  }
  const ready = () => act(() => client.emit('media.ready', { media_id: mediaId } as never))
  const line = (state: string) => screen.queryByTestId(`${s.prefix}-${state}`)
  return { asked, fail, ready, line, src: () => el()?.getAttribute('src'), unmount: r.unmount }
}

describe.each(SURFACES)('$name: a load error', (s) => {
  it('the relay holds the file: loads it once more, then says it did not open here, and never asks the Mac', async () => {
    const m = mount(s)
    const first = m.src()
    await m.fail()
    expect(m.src()).toBeTruthy()
    expect(m.src()).not.toBe(first)
    expect(m.line('unopened')).toBeNull()
    await m.fail()
    expect(m.line('unopened')?.textContent).toContain('open it on another device')
    expect(m.line('unopened')?.textContent).not.toMatch(BLAMES)
    // that was an answer: nothing goes on in the background
    heads = 0
    await wait(2 * ROUND_MS)
    expect(heads).toBe(0)
    expect(m.line('unopened')).toBeTruthy()
    expect(m.asked).toHaveLength(0)
  })

  it.each([404, 410])('the relay answers %i: asks the Mac once', async (status) => {
    answer = status
    const m = mount(s)
    await m.fail()
    expect(m.line('fetching')).toBeTruthy()
    expect(m.asked).toHaveLength(1)
  })

  it.each<Answer>(['reject', 'hang', 401, 429, 500, 503])(
    'no usable answer (%s): blames neither the Mac nor the file, and loads by itself once the relay answers',
    async (a) => {
      answer = a
      const m = mount(s)
      const first = m.src()
      await m.fail(ROUND_MS)
      expect(m.line('unopened')?.textContent).not.toMatch(BLAMES)
      expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
      answer = 200
      await wait(ROUND_MS)
      expect(m.line('unopened')).toBeNull()
      expect(m.src()).toBeTruthy()
      expect(m.src()).not.toBe(first)
      expect(m.asked).toHaveLength(0)
    },
  )
})
