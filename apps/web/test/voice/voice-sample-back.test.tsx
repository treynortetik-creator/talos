// @vitest-environment jsdom
// Play sample when the relay no longer has the sample's file: the Mac is asked for it, and the sample plays when it is back.
// Once the owner has been told it did not come, a late file never starts sound by itself.
import { mkFrame, t } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchTimeoutFor } from '../../src/features/threads/media.ts'
import { VoiceOnThisMac } from '../../src/features/voice-local/VoiceOnThisMac.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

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
