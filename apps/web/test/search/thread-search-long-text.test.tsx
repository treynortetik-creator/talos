// #1236: an unbroken query or attachment name must wrap inside the phone search results, not stretch them sideways.
import { cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HitRow } from '../../src/features/search/HitRow.tsx'
import { ThreadSearchPanel } from '../../src/features/search/ThreadSearchPanel.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(cleanup)
const wraps = (el: HTMLElement) => /\[overflow-wrap:anywhere\]|break-all|break-words/.test(el.className)

describe('long unbroken text in thread search', () => {
  it('the status line that echoes the query wraps', () => {
    renderWith(<ThreadSearchPanel threadId="general" threadName="General" onClose={vi.fn()} />, setup())
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'W'.repeat(200) } })
    expect(wraps(screen.getByTestId('thread-search-status'))).toBe(true)
  })
  it('a hit row wraps a long attachment name and title', () => {
    const name = `${'ww'.repeat(80)}-apricot.txt`
    render(name)
    const file = screen.getByText(new RegExp(name))
    expect(wraps(file)).toBe(true)
    expect(wraps(screen.getByText('title'))).toBe(true)
  })
})

function render(file: string) {
  renderWith(<HitRow title="title" snippet="s" file={file} badge="in file name" />, setup())
}
