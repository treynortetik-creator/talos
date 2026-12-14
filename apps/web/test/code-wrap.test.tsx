// @vitest-environment jsdom
// Wrapping long lines: a per-device default plus a local override on a source view and on a chat fence.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CodeView } from '../src/features/files/CodeView.tsx'
import { Markdown } from '../src/features/threads/Markdown.tsx'
import { getWrapDefault, setWrapDefault } from '../src/lib/wrapPref.ts'

beforeEach(() => localStorage.clear())
afterEach(cleanup)

const TOKEN = 'x'.repeat(400)
const SRC = `const a = 1\n  ${TOKEN}\nend\n`

describe('wrap preference', () => {
  it('defaults to off and is kept per device', () => {
    expect(getWrapDefault()).toBe(false)
    setWrapDefault(true)
    expect(getWrapDefault()).toBe(true)
    setWrapDefault(false)
    expect(getWrapDefault()).toBe(false)
  })
})

describe('CodeView wrap', () => {
  it('scrolls by default and wraps after the toggle, keeping line numbers and bytes', () => {
    render(<CodeView text={SRC} />)
    const view = screen.getByTestId('code-view')
    expect(view.querySelector('td.whitespace-pre')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /wrap/i }))
    const cells = Array.from(view.querySelectorAll('td:not([data-testid="line-no"])'))
    expect(cells.every((c) => c.className.includes('whitespace-pre-wrap') && c.className.includes('break-all'))).toBe(
      true,
    )
    expect(screen.getAllByTestId('line-no').map((n) => n.textContent)).toEqual(['1', '2', '3'])
    expect(cells.map((c) => c.textContent).join('\n')).toBe(SRC.replace(/\n$/, ''))
  })
  it('starts wrapped when the device default is on', () => {
    setWrapDefault(true)
    render(<CodeView text={SRC} />)
    expect(screen.getByTestId('code-view').querySelector('td.whitespace-pre-wrap')).not.toBeNull()
  })
})

describe('Markdown fence wrap', () => {
  it('a fence gets a Wrap button that toggles wrapping and leaves the copied text alone', () => {
    const { container } = render(<Markdown text={'```\n' + TOKEN + '\n```'} />)
    const pre = container.querySelector('pre') as HTMLElement
    expect(pre.hasAttribute('data-wrap')).toBe(false)
    fireEvent.click(container.querySelector('[data-wrap-code]') as HTMLElement)
    expect(pre.hasAttribute('data-wrap')).toBe(true)
    expect(pre.textContent).toContain(TOKEN)
  })
})
