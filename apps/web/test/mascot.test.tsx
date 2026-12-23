// @vitest-environment jsdom
// <Mascot>: the right clip per state, the right container per engine, the still under reduced motion, one clip at a time.
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Mascot, mascotSource, mascotStill } from '../src/ui/Mascot.tsx'

// The mascot draws only in the Mac app's window (owner, 2026-12-13): these tests are about the mascot, so they run as the Mac app.
vi.mock('../src/lib/native/detect.ts', async (orig) => ({
  ...(await orig<typeof import('../src/lib/native/detect.ts')>()),
  detectShell: () => 'desktop' as const,
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const reduced = (on: boolean) =>
  vi.stubGlobal(
    'matchMedia',
    (q: string) =>
      ({
        matches: on && q.includes('reduce'),
        media: q,
        addEventListener() {},
        removeEventListener() {},
      }) as unknown as MediaQueryList,
  )

describe('Mascot', () => {
  it('maps states to clips: HEVC .mov on Apple WebKit, VP9 .webm elsewhere', () => {
    expect(mascotSource('working', true)).toEqual({ src: '/brand/mascot/talos-working.mov', type: 'video/quicktime' })
    expect(mascotSource('working', false)).toEqual({ src: '/brand/mascot/talos-working.webm', type: 'video/webm' })
    expect(mascotSource('speaking', false).src).toBe('/brand/mascot/talos-talking.webm')
    expect(mascotSource('pleased', false).src).toBe('/brand/mascot/talos-idle.webm')
    expect(mascotStill('worried')).toBe('/brand/mascot/talos-worried.png')
  })

  it('reduced motion always shows the still, never a video', () => {
    reduced(true)
    const { container } = render(<Mascot state="working" size={120} />)
    expect(container.querySelector('video')).toBeNull()
    expect(container.querySelector('img')?.getAttribute('src')).toBe('/brand/mascot/talos-working.png')
    expect(screen.getByRole('img', { name: 'Talos is working' })).toBeTruthy()
  })
})
