// @vitest-environment jsdom
// The shared dialog must never be taller than the screen: at high zoom the viewport is tiny, so it caps its height and scrolls inside.
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../src/ui/dialog.tsx'

describe('shared dialog height', () => {
  it('has a viewport-relative max height and scrolls inside', () => {
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Turn on Slack?</DialogTitle>
          <DialogDescription>Long note</DialogDescription>
        </DialogContent>
      </Dialog>,
    )
    const cls = screen.getByRole('dialog').className.split(/\s+/)
    expect(cls.some((c) => /^max-h-\[calc\(100dvh-/.test(c) || /^max-h-\[\d+d?vh\]$/.test(c))).toBe(true)
    expect(cls).toContain('overflow-y-auto')
  })
})
