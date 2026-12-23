// The /drive screen at a glance (#2383): a paused reply says so with its time, Play is the one filled button, and at the
// largest text size the words grow while the round buttons stay round.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { DriveScreen } from '../../src/features/drive/index.tsx'
import { getDrive } from '../../src/features/drive/instance.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'
import { setup } from '../cards/helpers.tsx'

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
const classes = (el: Element) => el.className.split(/\s+/)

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

describe('the round buttons (TL10, TL13)', () => {
  it('Play is a filled cream circle with a black sign; Back and Next stay see-through', () => {
    mount()
    const play = classes(button('Play'))
    expect(play).toContain('bg-[var(--talos-cream)]')
    expect(play).toContain('text-[var(--talos-black)]')
    // Two backgrounds or two text colours on one element: the stylesheet order decides, and the see-through one won.
    expect(play).not.toContain('bg-transparent')
    expect(play).not.toContain('text-[var(--talos-cream)]')
    for (const name of ['Back 10 seconds', 'Next reply']) {
      expect(classes(button(name))).toContain('bg-transparent')
      expect(classes(button(name))).toContain('text-[var(--talos-cream)]')
    }
  })
})

describe('the words (TL13)', () => {
  it.each([true, false])('grown words can be scrolled to, so Exit is never cut off (driving: %s)', (driving) => {
    mount({ driving })
    const section = screen.getByTestId('drive-screen')
    expect(classes(section)).toContain('overflow-y-auto')
    expect(classes(section)).not.toContain('overflow-hidden')
    // On a short screen the page scrolls; it does not squeeze a button under its words.
    for (const b of section.querySelectorAll('button')) expect(classes(b)).toContain('shrink-0')
    // Plain centring pushes the top of a too-tall page above the edge, where no scroll reaches.
    expect(section.querySelector('.justify-center:not(button):has(h1)')).toBeNull()
  })
})
