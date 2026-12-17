// Audit D35: Undo after Done / Snooze, and a Done view with Restore.

import type { InboxItemT } from '@talos-app/protocol'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { restoreInboxItem, UNDO_MS, undoTarget } from '../../src/features/inbox/done.ts'
import { EventRow } from '../../src/features/inbox/EventRow.tsx'
import { InboxScreen } from '../../src/features/inbox/InboxScreen.tsx'
import { UndoStrip } from '../../src/features/inbox/undo.tsx'
import { ItemSheet } from '../../src/features/threads/ItemSheet.tsx'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { createHttp } from '../../src/lib/http.ts'
import { createSocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { makeItem, renderWith, setup } from '../cards/helpers.tsx'

function swipe(el: HTMLElement, dx: number) {
  fireEvent.pointerDown(el, { clientX: 100, clientY: 100, pointerId: 1 })
  fireEvent.pointerMove(el, { clientX: 100 + dx / 2, clientY: 100, pointerId: 1 })
  fireEvent.pointerMove(el, { clientX: 100 + dx, clientY: 100, pointerId: 1 })
  fireEvent.pointerUp(el, { clientX: 100 + dx, clientY: 100, pointerId: 1 })
}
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
    renderWith(<InboxScreen />, client)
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
    renderWith(<InboxScreen />, client)
    swipe(screen.getByText('Later please').closest('button') as HTMLElement, -120)
    expect(stateOf(client, item.id)).toBe('snoozed')
    expect(screen.getByTestId('inbox-undo').textContent).toContain('Snoozed')
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(stateOf(client, item.id)).toBe('read'))
  })

  it('Done from the Inbox item sheet offers exactly one visible Undo', async () => {
    const item = makeItem({ source: 'generic', title: 'Build finished', priority: 'normal' })
    const client = setup({ inbox: [item] })
    renderWith(<ThreadScreen />, client, '/t/inbox', '/t/:thread')
    await userEvent.click(await screen.findByRole('button', { name: /Build finished/ }))
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Done' }))
    expect(stateOf(client, item.id)).toBe('done')
    const undo = await screen.findAllByRole('button', { name: 'Undo' })
    expect(undo.map((button) => button.textContent)).toEqual(['Undo'])
    await userEvent.click(undo[0]!)
    await waitFor(() => expect(stateOf(client, item.id)).toBe('read'))
  })

  it('Snooze from the item sheet offers Undo too', async () => {
    const item = makeItem({ title: 'Sheet snooze', state: 'read' })
    const client = setup({ inbox: [item] })
    renderWith(<InboxScreen />, client)
    await userEvent.click(screen.getByText('Sheet snooze'))
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Snooze' }))
    expect(stateOf(client, item.id)).toBe('snoozed')
    expect(await screen.findByTestId('inbox-undo')).toBeTruthy()
  })

  it('the strip goes away on its own after the timer, and the change stands', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const item = makeItem({ title: 'Timed', state: 'read' })
    const client = setup({ inbox: [item] })
    renderWith(<InboxScreen />, client)
    swipe(screen.getByText('Timed').closest('button') as HTMLElement, 120)
    expect(screen.getByTestId('inbox-undo')).toBeTruthy()
    act(() => void vi.advanceTimersByTime(UNDO_MS - 100))
    expect(screen.getByTestId('inbox-undo')).toBeTruthy()
    act(() => void vi.advanceTimersByTime(200))
    expect(screen.queryByTestId('inbox-undo')).toBeNull()
    expect(stateOf(client, item.id)).toBe('done')
  })

  it('Undo still works when a list refresh already dropped the done item from the store', async () => {
    const item = makeItem({ title: 'Dropped by refresh', state: 'read' })
    const client = setup({ inbox: [item] })
    renderWith(<InboxScreen />, client)
    swipe(screen.getByText('Dropped by refresh').closest('button') as HTMLElement, 120)
    act(() => client.store.setState((s) => ({ ...s, inbox: s.inbox.filter((i) => i.id !== item.id) }))) // what a refresh does
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(stateOf(client, item.id)).toBe('read'))
    expect(screen.getByText('Dropped by refresh')).toBeTruthy()
  })

  it('expires the undo even when the inbox is unmounted at the deadline', () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const client = setup({ inbox: [makeItem({ title: 'Finish me' })] })
    const view = renderWith(<InboxScreen />, client)
    swipe(screen.getByText('Finish me').closest('button')!, 120)
    expect(screen.getByTestId('inbox-undo')).toBeTruthy()
    view.unmount()
    act(() => {
      vi.advanceTimersByTime(UNDO_MS + 1)
    })
    renderWith(<InboxScreen />, client)
    expect(screen.queryByTestId('inbox-undo')?.textContent).toBeUndefined()
  })
})

describe('Undo puts back what was there', () => {
  it('an unread item swiped to Done comes back unread, not read', async () => {
    const item = makeItem({ title: 'Still unread', state: 'new' })
    const client = setup({ inbox: [item] })
    renderWith(<InboxScreen />, client)
    swipe(screen.getByText('Still unread').closest('button') as HTMLElement, 120)
    expect(stateOf(client, item.id)).toBe('done')
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(stateOf(client, item.id)).toBe('new'))
  })

  it('undoTarget: new stays new, a snooze still pending returns, anything else is read', () => {
    const now = Date.parse('2026-10-31T12:00:00.000Z')
    const base = makeItem()
    expect(undoTarget({ ...base, state: 'new' }, now)).toBe('new')
    expect(undoTarget({ ...base, state: 'read' }, now)).toBe('read')
    expect(undoTarget({ ...base, state: 'snoozed', snooze_until: '2026-10-31T18:00:00.000Z' }, now)).toBe('snoozed')
    expect(undoTarget({ ...base, state: 'snoozed', snooze_until: '2026-10-31T08:00:00.000Z' }, now)).toBe('read')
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

  it('Snooze from a thread item sheet offers Undo', async () => {
    const item = makeItem({ title: 'Thread snooze item', state: 'read' })
    const client = setup({ inbox: [item] })
    renderWith(
      <>
        <SheetHost item={item} />
        <UndoStrip floating />
      </>,
      client,
    )
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Snooze' }))
    expect(stateOf(client, item.id)).toBe('snoozed')
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(stateOf(client, item.id)).toBe('read'))
  })

  it('the floating strip sits below the top safe area (the iPhone status bar)', async () => {
    const item = makeItem({ title: 'Safe area item', state: 'read' })
    const client = setup({ inbox: [item] })
    renderWith(
      <>
        <EventRow item={item} onOpen={() => {}} />
        <UndoStrip floating />
      </>,
      client,
    )
    swipe(screen.getByText('Safe area item').closest('button') as HTMLElement, 120)
    // jsdom has no env(): the class must put the strip at the inset plus its spacing, not a bare 8px
    expect(screen.getByTestId('inbox-undo').className).toContain('top-[calc(env(safe-area-inset-top)+0.5rem)]')
  })

  it('a swipe on an EventRow in a thread offers Undo', async () => {
    const item = makeItem({ title: 'Thread row', state: 'read' })
    const client = setup({ inbox: [item] })
    renderWith(
      <>
        <EventRow item={item} onOpen={() => {}} />
        <UndoStrip floating />
      </>,
      client,
    )
    swipe(screen.getByText('Thread row').closest('button') as HTMLElement, 120)
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(stateOf(client, item.id)).toBe('read'))
  })
})

describe('Done view (fake mode: the store is the list)', () => {
  beforeEach(() => vi.stubEnv('VITE_FAKE', '1'))

  it('lists done items newest first with Restore, and Restore brings one back to its tab', async () => {
    const a = makeItem({ title: 'Old done', state: 'done', ts: '2026-10-28T10:00:00.000Z' })
    const b = makeItem({ title: 'New done', state: 'done', ts: '2026-10-28T12:00:00.000Z' })
    const open = makeItem({ title: 'Still open' })
    const client = setup({ inbox: [a, b, open] })
    renderWith(<InboxScreen />, client)
    await userEvent.click(screen.getByRole('tab', { name: 'Done' }))
    const list = await screen.findByRole('list', { name: 'Done' })
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((li) => li.textContent?.includes('New done')),
    ).toEqual([true, false])
    expect(within(list).queryByText('Still open')).toBeNull()
    await userEvent.click(within(list).getByRole('button', { name: 'Restore Old done' }))
    await waitFor(() => expect(stateOf(client, a.id)).toBe('read'))
    await waitFor(() => expect(screen.queryByText('Old done')).toBeNull())
    expect(screen.getByRole('status').textContent).toContain('Restored to Priority')
    await userEvent.click(screen.getByRole('tab', { name: /^Priority/ }))
    expect(screen.getByText('Old done')).toBeTruthy()
  })

  it('says so when nothing is done yet', async () => {
    renderWith(<InboxScreen />, setup({ inbox: [makeItem()] }))
    await userEvent.click(screen.getByRole('tab', { name: 'Done' }))
    expect((await screen.findByTestId('done-empty')).textContent).toBe('Nothing finished yet.')
  })
})

describe('Done view (real mode: GET /api/inbox?state=done)', () => {
  const doneItem = makeItem({ title: 'Relay says done', state: 'done', priority: 'low' })
  const feed = (items: unknown[]) => ({ items, counts: { priority: 0, other: 0 } })

  it('fetches state=done from the relay and lists what it returns', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (u: string) => {
      urls.push(u)
      return Response.json(feed([doneItem]))
    })
    renderWith(<InboxScreen />, setup())
    await userEvent.click(screen.getByRole('tab', { name: 'Done' }))
    expect(await screen.findByText('Relay says done')).toBeTruthy()
    expect(urls).toContain('/api/inbox?state=done')
  })

  it('drops a listed item another tab restored (an inbox.update the store has no row for)', async () => {
    vi.stubGlobal('fetch', async () => Response.json(feed([doneItem])))
    const client = setup()
    renderWith(<InboxScreen />, client)
    await userEvent.click(screen.getByRole('tab', { name: 'Done' }))
    expect(await screen.findByText('Relay says done')).toBeTruthy()
    act(() => client.store.setState({ inboxStates: { [doneItem.id]: 'read' } }))
    await waitFor(() => expect(screen.queryByText('Relay says done')).toBeNull())
  })

  it('says so when the relay cut the Done list at its cap', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ ...feed([doneItem]), truncated: true }))
    renderWith(<InboxScreen />, setup())
    await userEvent.click(screen.getByRole('tab', { name: 'Done' }))
    expect((await screen.findByTestId('done-truncated')).textContent).toContain('200 newest')
  })

  it('does not claim nothing was finished when the only done row was unreadable', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ items: [], counts: { priority: 0, other: 0 }, unreadable: 1 }))
    renderWith(<InboxScreen />, setup())
    await userEvent.click(screen.getByRole('tab', { name: 'Done' }))
    await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull())
    expect(screen.queryByTestId('done-empty')?.textContent).toBeUndefined()
    expect(screen.getByTestId('done-unreadable').textContent).toContain('1 item could not be read')
  })

  it('shows no cut notice for a complete list', async () => {
    vi.stubGlobal('fetch', async () => Response.json(feed([doneItem])))
    renderWith(<InboxScreen />, setup())
    await userEvent.click(screen.getByRole('tab', { name: 'Done' }))
    await screen.findByText('Relay says done')
    expect(screen.queryByTestId('done-truncated')).toBeNull()
  })

  it('drops the Priority truncation warning on a complete Done response', async () => {
    const client = setup()
    client.store.setState({ inboxTruncated: true })
    const finished = makeItem({ title: 'Only finished item', state: 'done' })
    vi.stubGlobal('fetch', async () =>
      Response.json({ items: [finished], counts: { priority: 0, other: 0 }, truncated: false }),
    )
    renderWith(<InboxScreen />, client)
    expect(screen.getByText(/some mail was skipped/i)).toBeTruthy()
    await userEvent.click(screen.getByRole('tab', { name: 'Done' }))
    expect(await screen.findByText(finished.title)).toBeTruthy()
    expect(screen.queryByText(/some mail was skipped/i)?.textContent).toBeUndefined()
  })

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

  it('keeps Done out of its empty state while a retry is pending', async () => {
    const retry = Promise.withResolvers<Response>()
    let retrying = false
    vi.stubGlobal('fetch', async () => (retrying ? retry.promise : new Response(null, { status: 503 })))
    renderWith(<InboxScreen />, setup())
    await userEvent.click(screen.getByRole('tab', { name: 'Done' }))
    const button = await screen.findByRole('button', { name: 'Try again' })
    retrying = true
    await userEvent.click(button)
    const pendingText = screen.queryByTestId('done-empty')?.textContent
    const item = makeItem({ state: 'done', title: 'Finished after all' })
    retry.resolve(Response.json({ items: [item], counts: { priority: 0, other: 0 } }))
    expect(await screen.findByText(item.title)).toBeTruthy()
    expect(pendingText).toBeUndefined()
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

  it('an unreachable relay during Restore keeps the item on screen and does not refetch', async () => {
    const client = setup()
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('offline')
    })
    const refetch = vi.spyOn(client.api, 'inbox')
    await restoreInboxItem(client, doneItem, { pollMs: 1 })
    expect(stateOf(client, doneItem.id)).toBe('read')
    expect(refetch).not.toHaveBeenCalled()
  })

  it('preserves a completion received while the item sheet is open', async () => {
    vi.stubEnv('VITE_FAKE', '1')
    const item = makeItem({ title: 'Completed elsewhere' })
    const client = setup({ inbox: [item] })
    renderWith(<InboxScreen />, client)
    await userEvent.click(screen.getByText(item.title))
    const sheet = await screen.findByRole('dialog')
    await act(async () => client.updateInbox(item.id, { state: 'done' }))
    expect(stateOf(client, item.id)).toBe('done')
    const done = within(sheet).queryByRole('button', { name: 'Done' })
    if (done && sheet.isConnected) {
      await userEvent.click(done)
      const undo = screen.queryByRole('button', { name: 'Undo' })
      if (undo) await userEvent.click(undo)
    }
    expect(stateOf(client, item.id)).toBe('done')
  })
})

it('keeps an undone snooze open until the queued change reaches the relay', async () => {
  const original = makeItem({ state: 'new' })
  const snoozed = { ...original, state: 'snoozed' as const, snooze_until: '2099-01-01T08:00:00Z' }
  const feed = (items: (typeof original)[]) => ({ items, counts: { priority: 1, other: 0 } })
  const client = createSocketClient({
    storage: createMemoryStorage(),
    fetchImpl: async () => Response.json(feed([snoozed])),
  })
  try {
    await client.api.inbox('priority')
    const http = createHttp(async () => Response.json(feed([]))) // snoozed items are absent from Done
    await restoreInboxItem(client, original, { to: 'new', http, pollMs: 0 })
    expect(client.store.getState().inbox[0]?.state).toBe('new')
  } finally {
    client.close()
  }
})
