import { fireEvent, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ItemSheet } from '../../src/features/threads/ItemSheet.tsx'
import { makeItem, renderWith, setup } from '../cards/helpers.tsx'

describe('Ask from an event opened in a non-inbox thread', () => {
  it('fills the composer of the thread it navigates to', () => {
    const item = makeItem({ thread: 'work', title: 'Deploy failed' })
    const client = setup({ inbox: [item] })
    renderWith(<ItemSheet item={item} onClose={() => {}} />, client, '/t/work', '/t/:threadId')
    fireEvent.click(screen.getByRole('button', { name: /^Ask / }))
    expect(screen.getByTestId('location').textContent).toBe('/t/work')
    expect(useComposerStore.getState().prefill.work?.text ?? null).toBe('re: Deploy failed')
    expect(useComposerStore.getState().prefill.inbox?.text ?? null).toBeNull()
  })
})
