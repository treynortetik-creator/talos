import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { CodeView } from '../../src/features/files/CodeView.tsx'

afterEach(cleanup)

describe('CodeView cited line', () => {
  it('marks the cited line', () => {
    render(<CodeView text={'a\nb\nc\n'} line={2} />)
    expect(screen.getByTestId('cited-line').textContent).toContain('b')
  })
  it('marks nothing when the line is past the end', () => {
    render(<CodeView text={'a\nb\n'} line={9} />)
    expect(screen.queryByTestId('cited-line')).toBeNull()
  })
})
