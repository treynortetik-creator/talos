// @vitest-environment jsdom
// WP6 review fix (M5): one malformed row never blanks the thread, and a top-level crash says what to do.
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppErrorBoundary, RowErrorBoundary } from '../src/ui/ErrorBoundary.tsx'

function Boom(): never {
  throw new Error('bad frame')
}

describe('error boundaries', () => {
  afterEach(cleanup)

  it('a throwing row renders "Couldn\'t show this message" and its siblings survive', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    render(
      <>
        <RowErrorBoundary>
          <Boom />
        </RowErrorBoundary>
        <p>sibling</p>
      </>,
    )
    expect(screen.getByText("Couldn't show this message.")).toBeTruthy()
    expect(screen.getByText('sibling')).toBeTruthy()
  })

  it('the app boundary offers a reload', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    render(
      <AppErrorBoundary>
        <Boom />
      </AppErrorBoundary>,
    )
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy()
  })
})
