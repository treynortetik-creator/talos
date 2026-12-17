// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Counts how often the diagram code is pulled in: it must load only when a reply has a Mermaid fence.
const loads = vi.hoisted(() => ({ n: 0 }))
vi.mock('../../src/features/threads/mermaidImage.ts', async (original) => {
  loads.n++
  return await original()
})

const FLOW = 'flowchart LR\n  Agent --> Relay\n  Relay --> Phone'
const fence = (source: string) => `Here it is.\n\n\`\`\`mermaid\n${source}\n\`\`\`\n`

beforeEach(() => {
  vi.resetModules()
  loads.n = 0
  URL.createObjectURL = vi.fn(() => 'blob:diagram')
  URL.revokeObjectURL = vi.fn()
})
afterEach(cleanup)

const draw = async (text: string, diagrams?: boolean) => {
  const { Markdown } = await import('../../src/features/threads/Markdown.tsx')
  return render(<Markdown text={text} diagrams={diagrams} />)
}

describe('Mermaid fences in a reply', () => {
  it('stay plain code for a reply that does not ask for diagrams, and load nothing', async () => {
    await draw(fence(FLOW))
    expect(screen.queryByRole('region', { name: 'Mermaid diagram' })).toBeNull()
    expect(document.querySelector('pre code')?.textContent).toBe(`${FLOW}\n`)
    expect(loads.n).toBe(0)
  })

  it('load the renderer only when a diagram is asked for, then offer expand, code and copy', async () => {
    await draw('No diagram, just words.', true)
    expect(loads.n).toBe(0)
    await draw(fence(FLOW), true)
    await screen.findByRole('button', { name: 'Expand diagram' })
    expect(loads.n).toBe(1)
    expect(document.querySelector('pre')?.hidden).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Show code' }))
    expect(document.querySelector('pre')?.hidden).toBe(false)
    expect(document.querySelector('pre code')?.textContent).toBe(`${FLOW}\n`)
    fireEvent.click(screen.getByRole('button', { name: 'Show diagram' }))
    expect(screen.getByRole('button', { name: 'Expand diagram' })).toBeTruthy()
  })

  it('keep their source and say so when the diagram is malformed', async () => {
    await draw(fence('not a diagram'), true)
    expect(await screen.findByText('Unable to render diagram.')).toBeTruthy()
    expect(document.querySelector('pre')?.hidden).toBe(false)
    expect(screen.queryByRole('button', { name: 'Expand diagram' })).toBeNull()
  })

  it('keep their source and never start the renderer when the diagram is oversized', async () => {
    await draw(fence(`flowchart LR\n%%${'x'.repeat(8192)}`), true)
    expect(await screen.findByText('Diagram is too large to render.')).toBeTruthy()
    expect(document.querySelector('pre')?.hidden).toBe(false)
    await waitFor(() => expect(loads.n).toBe(0))
  })

  it('hide the code in the same paint that shows the picture, so both never show at once', async () => {
    // seen when the Expand button enters the page: a passive effect would hide the code only after this point
    const seen: unknown[] = []
    const watch = new MutationObserver(() => {
      if (document.querySelector('button[aria-label="Expand diagram"]') && seen.length === 0)
        seen.push(document.querySelector('pre')?.hidden)
    })
    watch.observe(document.body, { childList: true, subtree: true })
    await draw(fence(FLOW), true)
    await screen.findByRole('button', { name: 'Expand diagram' })
    watch.disconnect()
    expect(seen).toEqual([true])
  })
})
