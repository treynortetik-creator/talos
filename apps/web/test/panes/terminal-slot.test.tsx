// TerminalSlot: what counts as "something drawn over the slot" (the native view would hide it, so the rect is null). Radix
// dialogs say data-state; our own overlays say aria-modal (or a bare role=dialog) and no data-state.
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sent: Array<{ rect: unknown }> = []
vi.mock('../../src/lib/native/shell.ts', () => ({
  getShell: () => ({ kind: 'desktop', bridge: { send: (m: { rect: unknown }) => sent.push(m) } }),
  shellFeatures: () => ['shell-pane'],
}))
vi.mock('../../src/features/native/shellReady.ts', () => ({ onShellReady: () => () => {} }))

const { TerminalSlot } = await import('../../src/features/panes/TerminalSlot.tsx')

const frame = () =>
  act(async () => {
    await Promise.resolve() // MutationObserver schedules the frame
    vi.advanceTimersToNextFrame()
  })
const lastRect = () => sent.at(-1)?.rect ?? null
const overlay = (attrs: Record<string, string>) => {
  const el = document.createElement('div')
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
  document.body.appendChild(el)
  return el
}

describe('TerminalSlot covered()', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
    sent.length = 0
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    )
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 10,
      top: 20,
      width: 300,
      height: 200,
      right: 310,
      bottom: 220,
      x: 10,
      y: 20,
      toJSON: () => ({}),
    })
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    document.body.replaceChildren()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('hides the native terminal while a dialog is open', async () => {
    render(<TerminalSlot threadId="general" showing />)
    await frame()
    expect(lastRect()).not.toBeNull()
    const el = overlay({ role: 'dialog' })
    await frame()
    expect(lastRect()).toBeNull()
    el.remove()
    await frame()
    expect(lastRect()).not.toBeNull()
  })
})
