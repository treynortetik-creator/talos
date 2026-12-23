// Audit D35: Undo after Done / Snooze, and a Done view with Restore.

import type { InboxItemT } from '@talos-app/protocol'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { restoreInboxItem } from '../../src/features/inbox/done.ts'
import { InboxScreen } from '../../src/features/inbox/InboxScreen.tsx'
import { UndoStrip } from '../../src/features/inbox/undo.tsx'
import { ItemSheet } from '../../src/features/threads/ItemSheet.tsx'
import { createHttp } from '../../src/lib/http.ts'
import { makeItem, renderWith, setup } from '../cards/helpers.tsx'

function swipe(el: HTMLElement, dx: number) {
  fireEvent.pointerDown(el, { clientX: 100, clientY: 100, pointerId: 1 })
  fireEvent.pointerMove(el, { clientX: 100 + dx / 2, clientY: 100, pointerId: 1 })
  fireEvent.pointerMove(el, { clientX: 100 + dx, clientY: 100, pointerId: 1 })
  fireEvent.pointerUp(el, { clientX: 100 + dx, clientY: 100, pointerId: 1 })
}
/** The inbox list with the strip the thread screen draws over its message box. */
const Inbox = () => (
  <>
    <InboxScreen />
    <UndoStrip />
  </>
)
const stateOf = (client: ReturnType<typeof setup>, id: string) =>
  client.store.getState().inbox.find((i) => i.id === id)?.state

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }) // biome-ignore format: stub
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('Undo', () => {
  it('a swipe to Done offers Undo; Undo puts it back as read', async () => {
    const item = makeItem({ title: 'Swiped away', state: 'read' })
    const client = setup({ inbox: [item] })
    renderWith(<Inbox />, client)
    swipe(screen.getByText('Swiped away').closest('button') as HTMLElement, 120)
    expect(stateOf(client, item.id)).toBe('done')
    expect(screen.queryByText('Swiped away')).toBeNull() // gone from the list
    const strip = screen.getByTestId('inbox-undo')
    expect(strip.textContent).toContain('Marked done')
    await userEvent.click(within(strip).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(stateOf(client, item.id)).toBe('read'))
    expect(screen.getByText('Swiped away')).toBeTruthy()
    expect(screen.queryByTestId('inbox-undo')).toBeNull()
  })

  it('a swipe to Snooze offers Undo, and Undo clears the snooze', async () => {
    const item = makeItem({ title: 'Later please', state: 'read' })
    const client = setup({ inbox: [item] })
    renderWith(<Inbox />, client)
    swipe(screen.getByText('Later please').closest('button') as HTMLElement, -120)
    expect(stateOf(client, item.id)).toBe('read') // asked first: nothing is snoozed yet
    await userEvent.click(screen.getByRole('button', { name: /^In an hour/ }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(stateOf(client, item.id)).toBe('snoozed')
    expect(screen.getByTestId('inbox-undo').textContent).toContain('Snoozed')
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(stateOf(client, item.id)).toBe('read'))
  })
})

describe('Undo puts back what was there', () => {
  it('an unread item swiped to Done comes back unread, not read', async () => {
    const item = makeItem({ title: 'Still unread', state: 'new' })
    const client = setup({ inbox: [item] })
    renderWith(<Inbox />, client)
    swipe(screen.getByText('Still unread').closest('button') as HTMLElement, 120)
    expect(stateOf(client, item.id)).toBe('done')
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(stateOf(client, item.id)).toBe('new'))
  })
})

function SheetHost({ item }: { item: InboxItemT }) {
  const [open, setOpen] = useState<InboxItemT | null>(item) // closes on Done / Snooze, like the thread screen does
  return <ItemSheet item={open} onClose={() => setOpen(null)} />
}

describe('Undo on the other Done and Snooze surfaces', () => {
  it('Done from a thread item sheet offers Undo and Undo restores it', async () => {
    const item = makeItem({ title: 'Thread sheet item', state: 'read' })
    const client = setup({ inbox: [item] })
    renderWith(
      <>
        <SheetHost item={item} />
        <UndoStrip floating />
      </>,
      client,
    )
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Done' }))
    expect(stateOf(client, item.id)).toBe('done')
    expect(screen.getByTestId('inbox-undo').textContent).toContain('Marked done')
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(stateOf(client, item.id)).toBe('read'))
  })
})

describe('Done view (real mode: GET /api/inbox?state=done)', () => {
  const doneItem = makeItem({ title: 'Relay says done', state: 'done', priority: 'low' })
  const feed = (items: unknown[]) => ({ items, counts: { priority: 0, other: 0 } })

  it('a failed load says so and Try again loads it', async () => {
    let ok = false
    vi.stubGlobal('fetch', async () => (ok ? Response.json(feed([doneItem])) : new Response('{}', { status: 500 })))
    renderWith(<InboxScreen />, setup())
    await userEvent.click(screen.getByRole('tab', { name: 'Done' }))
    expect((await screen.findByTestId('done-error')).textContent).toContain("Couldn't load")
    expect(screen.queryByTestId('done-empty')).toBeNull() // an error never reads as empty
    ok = true
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Relay says done')).toBeTruthy()
    expect(screen.queryByTestId('done-error')).toBeNull()
  })

  // Driven by the restore's own looks at the Done list, never by timing: the restore gets its own http (no other screen or test
  // shares it, so nothing else counts as a look), only `?state=done` is answered, and the relay "applies" the change on the
  // restore's 2nd look, so the 1st still shows the item. (It once counted every fetch, a Done list still mounted by an earlier
  // test's screen included, and flaked under load when those landed in between.)
  it('Restore puts the item back in the store even though a refresh had dropped it, and refetches only after the relay applied it', async () => {
    const client = setup() // the store does not hold the item: a list refresh dropped it
    let relayApplied = false
    let looks = 0
    const http = createHttp(async (u) => {
      if (!String(u).includes('state=done')) return new Response('{}', { status: 404 })
      looks += 1
      if (looks >= 2) relayApplied = true
      return Response.json(feed(relayApplied ? [] : [doneItem]))
    })
    const refetch = vi.spyOn(client.api, 'inbox')
    let refetchedAfterApplied: boolean | null = null
    refetch.mockImplementation(async () => {
      refetchedAfterApplied = relayApplied
      return { items: [], counts: { priority: 0, other: 0 } }
    })
    await restoreInboxItem(client, doneItem, { pollMs: 0, http })
    expect(stateOf(client, doneItem.id)).toBe('read') // back in the store, not lost to a no-op update
    expect(looks).toBe(2) // it looked, saw the item still done, and looked again
    expect(refetch).toHaveBeenCalledTimes(1)
    expect(refetch).toHaveBeenCalledWith('other') // the low-priority item's tab
    expect(refetchedAfterApplied).toBe(true) // not before the relay had applied it
  })
})
