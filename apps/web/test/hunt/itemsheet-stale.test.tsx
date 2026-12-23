import type { InboxItemT } from '@talos-app/protocol'
import { act, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { UndoStrip } from '../../src/features/inbox/undo.tsx'
import { ItemSheet } from '../../src/features/threads/ItemSheet.tsx'
import { makeItem, renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => vi.unstubAllEnvs())

/** What ThreadScreen does: keeps the row it was opened with in state and passes it to ItemSheet. */
function Host({ initial }: { initial: InboxItemT }) {
  const [item, setItem] = useState<InboxItemT | null>(initial)
  return (
    <>
      <UndoStrip />
      <ItemSheet item={item} onClose={() => setItem(null)} />
    </>
  )
}

describe('thread item sheet (ItemSheet) after the item is finished elsewhere', () => {
  it('closes, and stays closed, when another device finishes the item then reopens it', async () => {
    vi.stubEnv('VITE_FAKE', '1')
    const item = makeItem({ thread: 'work', title: 'Deploy failed' })
    const client = setup({ inbox: [item] })
    renderWith(<Host initial={item} />, client)
    await screen.findByRole('dialog')
    await act(async () => client.updateInbox(item.id, { state: 'done' })) // finished on the laptop
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await act(async () => client.updateInbox(item.id, { state: 'new' })) // undone on the laptop
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
