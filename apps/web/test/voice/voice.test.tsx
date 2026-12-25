import { mkFrame, t } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchTimeoutFor } from '../../src/features/threads/media.ts'
import { VoiceOnThisMac } from '../../src/features/voice-local/VoiceOnThisMac.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'

// Settings > Voice > "Voice on your Mac (free, private)": hidden on a Mac that does not list voice-local/1 (nothing is sent),
// otherwise status, a download with progress and a disk note, the picker, Play sample, the engine choice for an owner who has
// a voice command of their own, and Remove.
describe('voice local', () => {
  const played: string[] = []
  beforeEach(() => {
    played.length = 0
    vi.stubGlobal(
      'Audio',
      class {
        src: string
        constructor(src: string) {
          this.src = src
        }
        play() {
          played.push(this.src)
          return Promise.resolve()
        }
        pause() {}
        addEventListener() {}
        removeEventListener() {}
      },
    )
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })
  const show = (client: FakeClient) =>
    render(
      <ClientProvider client={client}>
        <VoiceOnThisMac readOnly={false} pollMs={10} />
      </ClientProvider>,
    )

  describe('Voice on your Mac', () => {
    it('a Mac that does not list voice-local/1 gets a plain note and no controls, and nothing is sent', async () => {
      const client = createFakeClient({ noVoiceLocal: true })
      show(client)
      expect(await screen.findByText(/Update Talos on your Mac/)).toBeTruthy()
      expect(screen.queryByRole('button', { name: /Download/ })).toBeNull()
      expect(client.fakeVoiceLocal.calls).toEqual([])
    })

    it('before the download: says the Mac voice is used, shows the size, and downloads with progress until Ready', async () => {
      const client = createFakeClient()
      show(client)
      expect(await screen.findByText(/built-in Mac voice/)).toBeTruthy()
      const btn = screen.getByRole('button', { name: /Download/ })
      expect(btn.textContent).toMatch(/1000 MB|1 GB/)
      await userEvent.click(btn)
      client.fakeVoiceLocal.progress(40, 'model')
      const bar = await screen.findByRole('progressbar')
      await waitFor(() => expect(bar.getAttribute('aria-valuenow')).toBe('40'))
      client.fakeVoiceLocal.finish()
      expect(await screen.findByText(/^Ready\./)).toBeTruthy()
      expect(screen.getByRole('button', { name: /Remove/ })).toBeTruthy()
    })

    it('the picker saves the voice, and Play sample plays what the Mac made for that voice', async () => {
      const client = createFakeClient()
      show(client)
      const pick = (await screen.findByLabelText('Voice')) as HTMLSelectElement
      expect(pick.options.length).toBe(6)
      await userEvent.selectOptions(pick, 'bm_george')
      await waitFor(() => expect(client.fakeVoiceLocal.status0().voice).toBe('bm_george'))
      await userEvent.click(screen.getByRole('button', { name: /Play sample/ }))
      await waitFor(() => expect(played.length).toBe(1))
      expect(client.fakeVoiceLocal.calls).toContain('sample:bm_george')
    })

    it('Remove asks the Mac to delete the download and goes back to the built-in voice', async () => {
      const client = createFakeClient()
      client.fakeVoiceLocal.finish()
      show(client)
      await userEvent.click(await screen.findByRole('button', { name: /Remove/ }))
      await waitFor(() => expect(client.fakeVoiceLocal.status0().phase).toBe('not_installed'))
      expect(await screen.findByText(/built-in Mac voice/)).toBeTruthy()
    })

    it('says once, in small text, that the audio still travels to the phone through the server', async () => {
      show(createFakeClient())
      expect(await screen.findByText(/through your Talos server/)).toBeTruthy()
    })
  })

  it('discards a pending voice sample after leaving Settings', async () => {
    const { act } = await import('@testing-library/react')
    const client = createFakeClient()
    const sample = await client.fakeVoiceLocal.sample('af_heart')
    const pending = Promise.withResolvers<typeof sample>()
    vi.spyOn(client.fakeVoiceLocal, 'sample').mockReturnValue(pending.promise)
    const view = show(client)
    await userEvent.click(await screen.findByRole('button', { name: /Play sample/ }))
    view.unmount()
    await act(async () => {
      pending.resolve(sample)
    })
    expect(played).toHaveLength(0)
  })
})

// Play sample when the relay no longer has the sample's file: the Mac is asked for it, and the sample plays when it is back.
// Once the owner has been told it did not come, a late file never starts sound by itself.
describe('voice sample back', () => {
  vi.setConfig({ testTimeout: t(65_000) })

  const SAMPLE = 'md_01JBF3V7Q8K2M4N6P8R0S2T4AC' // the fake Mac's sample
  const OTHER = 'md_01JZZZZZZZZZZZZZZZZZZZZZZZ'

  /** What a load gives: the file, no file (a 410 body is no audio), or a browser that will not play without a tap. */
  let load: 'plays' | 'gone' | 'blocked' = 'gone'
  /** Browsers differ in which comes first when a load fails: the `error` event or play()'s rejection. */
  let rejectsFirst = false
  let sounding: string[] = []
  let paused = 0

  class StubAudio extends EventTarget {
    error: { code: number } | null = null
    constructor(public src: string) {
      super()
    }
    play(): Promise<void> {
      if (load === 'plays') {
        this.error = null
        sounding.push(this.src)
        return Promise.resolve()
      }
      if (load === 'blocked') return Promise.reject(new DOMException('no gesture', 'NotAllowedError'))
      return new Promise((_, reject) => {
        const no = () => reject(new DOMException('no source', 'NotSupportedError'))
        queueMicrotask(() => {
          this.error = { code: 4 }
          if (rejectsFirst) {
            no()
            setTimeout(() => this.dispatchEvent(new Event('error')), 0)
          } else {
            this.dispatchEvent(new Event('error'))
            no()
          }
        })
      })
    }
    pause() {
      paused++
    }
  }

  beforeEach(() => {
    load = 'gone'
    rejectsFirst = false
    sounding = []
    paused = 0
    vi.stubGlobal('Audio', StubAudio)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
  const tap = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Play sample' }))
    await wait(1)
  }
  const alertText = () => screen.queryByRole('alert')?.textContent ?? null
  const waitingText = () => screen.queryByRole('status')?.textContent ?? null

  /** Settings, Voice, on a client that can ask the Mac for a file. */
  async function settings(o: { canAsk?: boolean } = {}) {
    const asked: string[] = []
    const heard = new Map<string, Set<(f: never) => void>>()
    const base = createFakeClient()
    base.fakeVoiceLocal.finish()
    const client = Object.assign(Object.create(base) as typeof base, {
      ...(o.canAsk === false ? {} : { fetchMedia: (id: string) => void asked.push(id) }),
      onFrame: (type: string, fn: (f: never) => void) => {
        const set = heard.get(type) ?? new Set()
        heard.set(type, set.add(fn))
        return () => void set.delete(fn)
      },
    })
    const hear = async (type: string, f: unknown) => {
      act(() => {
        for (const fn of [...(heard.get(type) ?? [])]) fn(f as never)
      })
      await wait(1)
    }
    const view = render(
      <ClientProvider client={client}>
        <VoiceOnThisMac readOnly={false} />
      </ClientProvider>,
    )
    await wait(1)
    return {
      view,
      asked,
      listeners: () => heard.get('media.ready')?.size ?? 0,
      connection: (s: Parameters<typeof base.setConnection>[0]) => act(() => base.setConnection(s)),
      ready: (id = SAMPLE) => hear('media.ready', mkFrame('media.ready', { media_id: id })),
      refuse: (code: string, id = SAMPLE) =>
        hear('error', { ...mkFrame('error', { code: code as 'internal', message: 'no' }), media_id: id }),
    }
  }

  describe.each([
    ['the error event first', false],
    ["play()'s rejection first", true],
  ])('Play sample when the relay has lost the file (%s)', (_name, first) => {
    beforeEach(() => {
      rejectsFirst = first
    })

    it('plays the sample once the Mac has sent it back', async () => {
      const c = await settings()
      await tap()
      expect(c.asked, 'asked once').toEqual([SAMPLE])
      expect(alertText(), 'waiting is not a failure').toBeNull()
      expect(waitingText()).toMatch(/from your Mac/)
      load = 'plays'
      await c.ready(OTHER)
      expect(sounding, "another file's arrival is not this sample's").toEqual([])
      await c.ready()
      expect(sounding).toEqual([expect.stringMatching(new RegExp(`^/media/${SAMPLE}\\?.*r=1$`))])
      expect(waitingText()).toBeNull()
      await c.ready()
      await wait(60_000)
      expect(sounding, 'played once').toHaveLength(1)
      expect(alertText(), 'no late failure over it').toBeNull()
    })
  })

  describe('Play sample when the file does not come back', () => {
    it('says the Mac did not answer, and a file that comes later makes no sound', async () => {
      const c = await settings()
      await tap()
      await wait(fetchTimeoutFor(100))
      expect(alertText()).toMatch(/Your Mac didn't answer/)
      expect(waitingText()).toBeNull()
      load = 'plays'
      await c.ready()
      expect(sounding).toEqual([])
      await tap()
      expect(sounding, 'the next tap plays').toHaveLength(1)
      expect(alertText()).toBeNull()
    })
  })
})
