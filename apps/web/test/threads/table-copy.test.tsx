// A table in an answer has one Copy button above it, and it copies a table that pastes as a table.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TableCopyButtons } from '../../src/features/threads/TableCopy.tsx'

afterEach(() => {
  cleanup()
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('copying a table', () => {
  it('copies it as a table at one tap, with no choice of formats', async () => {
    const written: Record<string, Blob>[] = []
    vi.stubGlobal(
      'ClipboardItem',
      class {
        constructor(readonly parts: Record<string, Blob>) {}
      },
    )
    vi.stubGlobal('navigator', {
      clipboard: { write: async (items: { parts: Record<string, Blob> }[]) => void written.push(items[0]!.parts) },
    })
    const box = createRef<HTMLDivElement>()
    const chat = document.body.appendChild(document.createElement('div'))
    chat.innerHTML = '<table><tbody><tr><td>Tram</td><td>8:05</td></tr></tbody></table>'
    ;(box as { current: HTMLDivElement }).current = chat
    render(<TableCopyButtons box={box} html={chat.innerHTML} />)
    const button = await screen.findByRole('button', { name: 'Copy table' })
    expect(button.closest('.table-copy')?.nextElementSibling?.tagName).toBe('TABLE')
    await act(async () => void fireEvent.click(button))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(written).toHaveLength(1)
    expect(Object.keys(written[0]!)).toContain('text/html')
  })
})
