import { fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { restoreInboxItem } from '../../src/features/inbox/done.ts'
import { InboxScreen } from '../../src/features/inbox/InboxScreen.tsx'
import { UndoStrip } from '../../src/features/inbox/undo.tsx'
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

describe('Done view (real mode: GET /api/inbox?state=done)', () => {
  const doneItem = makeItem({ title: 'Relay says done', state: 'done', priority: 'low' })
  const feed = (items: unknown[]) => ({ items, counts: { priority: 0, other: 0 } })

  it('Restore puts the item back in the store even though a refresh had dropped it', async () => {
    const client = setup() // the store does not hold the item: a list refresh dropped it
    let relayApplied = false
    let looks = 0
    const http = createHttp(async (u) => {
      if (!String(u).includes('state=done')) return new Response('{}', { status: 404 })
      looks += 1
      if (looks >= 2) relayApplied = true
      return Response.json(feed(relayApplied ? [] : [doneItem]))
    })
    await restoreInboxItem(client, doneItem, { pollMs: 0, http })
    expect(stateOf(client, doneItem.id)).toBe('read') // back in the store, not lost to a no-op update
  })
})
