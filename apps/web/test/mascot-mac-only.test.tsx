// @vitest-environment jsdom
// Owner rule (2026-12-13): the mascot shows only inside the Mac app's window. Never in a plain browser, never at phone width.
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Mascot } from '../src/ui/Mascot.tsx'

const shell = vi.hoisted(() => ({ kind: 'none' as 'none' | 'desktop' }))
vi.mock('../src/lib/native/detect.ts', async (orig) => ({
  ...(await orig<typeof import('../src/lib/native/detect.ts')>()),
  detectShell: () => shell.kind,
}))

const width = (phone: boolean) =>
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: phone && q.includes('max-width'),
    media: q,
    addEventListener() {},
    removeEventListener() {},
  }))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it.each([
  ['nothing in a plain browser at desktop width', 'none', false, undefined],
  ['the mascot in the Mac app at desktop width', 'desktop', false, 'pleased'],
  ['nothing at phone width, even in the Mac app', 'desktop', true, undefined],
] as const)('draws %s', (_name, kind, phone, state) => {
  shell.kind = kind
  width(phone)
  window.dispatchEvent(new Event('load'))
  const { container } = render(<Mascot state="pleased" size={56} />)
  expect(container.querySelector('.mascot')?.getAttribute('data-state')).toBe(state)
  expect(container.innerHTML === '').toBe(state === undefined)
  if (state) expect(container.querySelector('source')?.getAttribute('src')).toMatch(/\.mov$/)
})
