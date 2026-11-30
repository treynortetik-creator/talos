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

const frame = () => act(async () => new Promise((r) => requestAnimationFrame(() => r(undefined))))
const lastRect = () => sent.at(-1)?.rect ?? null
const overlay = (attrs: Record<string, string>) => {
  const el = document.createElement('div')
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
  document.body.appendChild(el)
  return el
}

describe('TerminalSlot covered()', () => {
  beforeEach(() => {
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
    document.body.replaceChildren()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('sends the rect with nothing over it', async () => {
    render(<TerminalSlot threadId="general" showing />)
    await frame()
    expect(lastRect()).toEqual({ x: 10, y: 20, width: 300, height: 200 })
  })

  it.each([
    ['an aria-modal overlay without data-state', { role: 'dialog', 'aria-modal': 'true' }],
    ['an aria-modal element with no role', { 'aria-modal': 'true' }],
    ['a bare role=dialog without data-state', { role: 'dialog' }],
    ['a bare role=alertdialog without data-state', { role: 'alertdialog' }],
    ['an open Radix dialog', { role: 'dialog', 'data-state': 'open' }],
  ])('%s: rect is null, and back when it goes', async (_n, attrs) => {
    render(<TerminalSlot threadId="general" showing />)
    await frame()
    const el = overlay(attrs)
    await frame()
    expect(lastRect()).toBeNull()
    el.remove()
    await frame()
    expect(lastRect()).not.toBeNull()
  })

  it.each([
    ['a closed Radix dialog', { role: 'dialog', 'data-state': 'closed' }],
    ['a hidden bare dialog', { role: 'dialog', hidden: '' }],
    ['an aria-hidden bare dialog', { role: 'dialog', 'aria-hidden': 'true' }],
  ])('%s: the rect is still sent', async (_n, attrs) => {
    render(<TerminalSlot threadId="general" showing />)
    await frame()
    overlay(attrs)
    await frame()
    expect(lastRect()).not.toBeNull()
  })
})
