import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CodeView, WINDOW_FROM } from '../../src/features/files/CodeView.tsx'

afterEach(cleanup)

const big = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n')

describe('CodeView with a large file', () => {
  it('mounts only the lines near the top, with real numbers', () => {
    render(<CodeView text={big(50_000)} />)
    const nums = screen.getAllByTestId('line-no')
    expect(nums.length).toBeLessThan(200)
    expect(nums[0]?.textContent).toBe('1')
    expect(screen.getByTestId('code-view').textContent).toContain('line 1')
  })
  it('mounts every line of a small file', () => {
    render(<CodeView text={big(WINDOW_FROM - 1)} />)
    expect(screen.getAllByTestId('line-no')).toHaveLength(WINDOW_FROM - 1)
  })
  it('keeps numbers right when the scroll box moves', () => {
    render(<CodeView text={big(50_000)} />)
    const box = screen.getByTestId('code-scroll')
    Object.defineProperty(box, 'scrollTop', { value: 20 * 30_000, configurable: true })
    act(() => {
      fireEvent.scroll(box)
    })
    const nums = screen.getAllByTestId('line-no').map((n) => Number(n.textContent))
    expect(nums.length).toBeLessThan(200)
    expect(nums).toContain(30_001)
    expect(nums).not.toContain(1)
  })
  it('handles one very long line and a large multibyte log', () => {
    const long = 'x'.repeat(2_000_000)
    render(<CodeView text={`${long}\n${big(WINDOW_FROM)}`} />)
    expect(screen.getAllByTestId('line-no').length).toBeLessThan(200)
    cleanup()
    const log = Array.from({ length: 20_000 }, (_, i) => `日本語ログ ${i + 1} 🙂`).join('\n')
    render(<CodeView text={log} />)
    expect(screen.getByTestId('code-view').textContent).toContain('日本語ログ 1 🙂')
  })
  it('puts a cited line deep in a big file on screen', () => {
    render(<CodeView text={big(50_000)} line={40_000} />)
    expect(screen.getByTestId('cited-line').textContent).toContain('line 40000')
  })
  it('says on screen that Wrap is off for a large file, and what find and copy reach', () => {
    render(<CodeView text={big(WINDOW_FROM)} />)
    const note = screen.getByTestId('window-note')
    expect(note.textContent).toMatch(/wrap is off/i)
    expect(note.textContent).toMatch(/find/i)
    cleanup()
    render(<CodeView text={big(10)} />)
    expect(screen.queryByTestId('window-note')).toBeNull()
  })
  it('keeps the place when Show more carries a file across the window threshold', () => {
    const { rerender } = render(<CodeView text={big(WINDOW_FROM - 1)} />)
    rerender(<CodeView text={big(WINDOW_FROM + 500)} />)
    const nums = screen.getAllByTestId('line-no').map((n) => Number(n.textContent))
    expect(nums).toContain(WINDOW_FROM - 1)
    expect(nums[0]).toBeGreaterThan(1)
    expect(screen.getByTestId('code-scroll').scrollTop).toBeGreaterThan(0)
  })
  it('does not jump when a different file replaces the text', () => {
    const { rerender } = render(<CodeView text={big(WINDOW_FROM - 1)} />)
    rerender(<CodeView text={`other\n${big(WINDOW_FROM + 500)}`} />)
    expect(screen.getByTestId('code-scroll').scrollTop).toBe(0)
  })
  it('sizes rows to the real line height so text size does not skew the rows', () => {
    const real = window.getComputedStyle
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      const cs = real(el, pseudo)
      return new Proxy(cs, { get: (t, k) => (k === 'lineHeight' ? '30px' : Reflect.get(t, k)) })
    })
    render(<CodeView text={big(WINDOW_FROM)} />)
    const row = screen.getAllByTestId('line-no')[0]?.parentElement as HTMLElement
    expect(row.style.height).toBe('30px')
    expect(row.style.lineHeight).toBe('30px')
    vi.restoreAllMocks()
  })
})
