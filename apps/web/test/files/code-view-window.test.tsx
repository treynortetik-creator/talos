import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { CodeView } from '../../src/features/files/CodeView.tsx'

afterEach(cleanup)

const big = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n')

describe('CodeView with a large file', () => {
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
  it('puts a cited line deep in a big file on screen', () => {
    render(<CodeView text={big(50_000)} line={40_000} />)
    expect(screen.getByTestId('cited-line').textContent).toContain('line 40000')
  })
})
