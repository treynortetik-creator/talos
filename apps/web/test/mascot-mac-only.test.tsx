// @vitest-environment jsdom
// Owner rule (2026-12-13): the mascot shows only inside the Mac app's window. Never in a plain browser, never at phone width.
import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Mascot } from '../src/ui/Mascot.tsx'

const shell = vi.hoisted(() => ({ kind: 'none' as 'none' | 'desktop' }))
vi.mock('../src/lib/native/detect.ts', async (orig) => ({
  ...(await orig<typeof import('../src/lib/native/detect.ts')>()),
  detectShell: () => shell.kind,
}))

const width = (phone: boolean) =>
  vi.stubGlobal(
    'matchMedia',
    (q: string) =>
      ({
        matches: phone && q.includes('max-width'),
        media: q,
        addEventListener() {},
        removeEventListener() {},
      }) as unknown as MediaQueryList,
  )

beforeEach(() => {
  shell.kind = 'none'
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Mascot is Mac-app only', () => {
  it('draws nothing in a plain browser at desktop width', () => {
    width(false)
    const { container } = render(<Mascot state="pleased" size={56} />)
    expect(container.innerHTML).toBe('')
  })

  it('draws in the Mac app at desktop width', () => {
    shell.kind = 'desktop'
    width(false)
    const { container } = render(<Mascot state="pleased" size={56} />)
    expect(container.querySelector('.mascot')?.getAttribute('data-state')).toBe('pleased')
  })

  it('draws nothing at phone width, even in the Mac app', () => {
    shell.kind = 'desktop'
    width(true)
    const { container } = render(<Mascot state="pleased" size={56} />)
    expect(container.innerHTML).toBe('')
  })
})
