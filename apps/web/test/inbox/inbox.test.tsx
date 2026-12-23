import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { InboxScreen } from '../../src/features/inbox/InboxScreen.tsx'
import { makeItem, renderWith, setup } from '../cards/helpers.tsx'

const XSS = '<img src=x onerror=alert(1)> **bold** [x](javascript:alert(1)) <script>alert(2)</script>'

function seeded() {
  const items = [
    makeItem({ title: 'High one', priority: 'high', ts: '2026-10-28T15:00:00.000Z' }),
    makeItem({ title: 'Normal one', priority: 'normal', ts: '2026-10-28T15:10:00.000Z' }),
    makeItem({ title: 'Low one', priority: 'low', ts: '2026-10-28T15:20:00.000Z' }),
    makeItem({ title: 'Done already', priority: 'high', state: 'done' }),
    makeItem({
      title: 'Snoozed already',
      priority: 'high',
      state: 'snoozed',
      snooze_until: '2026-10-29T08:00:00.000Z',
    }),
  ]
  return { items, client: setup({ inbox: items }) }
}

function swipe(el: HTMLElement, dx: number) {
  fireEvent.pointerDown(el, { clientX: 100, clientY: 100, pointerId: 1 })
  fireEvent.pointerMove(el, { clientX: 100 + dx / 2, clientY: 100, pointerId: 1 })
  fireEvent.pointerMove(el, { clientX: 100 + dx, clientY: 100, pointerId: 1 })
  fireEvent.pointerUp(el, { clientX: 100 + dx, clientY: 100, pointerId: 1 })
}

describe('InboxScreen', () => {
  it('swiping a row right marks it done and the counts drop', () => {
    const { items, client } = seeded()
    renderWith(<InboxScreen />, client)
    const row = screen.getByText('High one').closest('button') as HTMLElement
    swipe(row, 120)
    expect(client.store.getState().inbox.find((i) => i.id === items[0]?.id)?.state).toBe('done')
    expect(screen.getByRole('tab', { name: 'Priority (1)' })).toBeTruthy()
    expect(screen.queryByText('High one')).toBeNull()
  })

  it('swiping left asks until when, and Close changes nothing', () => {
    const { items, client } = seeded()
    renderWith(<InboxScreen />, client)
    swipe(screen.getByText('High one').closest('button') as HTMLElement, -120)
    const it = () => client.store.getState().inbox.find((i) => i.id === items[0]?.id)
    const before = it()?.state
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(it()?.state).toBe(before)
    swipe(screen.getByText('High one').closest('button') as HTMLElement, -120)
    fireEvent.click(screen.getByRole('button', { name: /^Tomorrow morning/ }))
    expect(it()?.state).toBe('snoozed')
    expect(it()?.snooze_until).toMatch(/T\d\d:00:00\.000Z$/)
  })

  it('does not claim an empty inbox after a failed initial load', async () => {
    const client = setup()
    const inbox = vi.spyOn(client.api, 'inbox').mockRejectedValue(new Error('HTTP 503'))
    renderWith(<InboxScreen />, client)
    await act(async () => {
      await Promise.allSettled(inbox.mock.results.map((r) => r.value))
    })
    expect(inbox).toHaveBeenCalledWith('priority')
    expect(screen.queryByTestId('inbox-empty')?.textContent).toBeUndefined()
  })

  it('retries the failed tab and clears the error after a successful response', async () => {
    const client = setup()
    const inbox = vi.spyOn(client.api, 'inbox').mockRejectedValueOnce(new Error('HTTP 503'))
    renderWith(<InboxScreen />, client)
    const alert = await screen.findByRole('alert')
    await userEvent.click(within(alert).getByRole('button', { name: 'Try again' }))
    expect(inbox.mock.calls).toEqual([['priority'], ['priority']])
    expect(await screen.findByTestId('inbox-empty')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('an event title with <img onerror> and markdown renders as literal text', () => {
    const client = setup({ inbox: [makeItem({ title: XSS, summary: XSS })] })
    const { container } = renderWith(<InboxScreen />, client)
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('strong')).toBeNull()
    expect(container.querySelector('a')).toBeNull()
    expect(screen.getAllByText(XSS, { selector: 'span' })).toHaveLength(2) // title and summary, as text
  })

  it('opening an item shows the sheet, marks it read, and offers Done / Snooze / Ask', async () => {
    const item = makeItem({ title: 'Needs a look', url: 'https://example.com/pr/1' })
    const client = setup({ inbox: [item] })
    renderWith(<InboxScreen />, client)
    await userEvent.click(screen.getByText('Needs a look'))
    const dialog = await screen.findByRole('dialog')
    expect(
      within(dialog)
        .getByRole('link', { name: /Open on example\.com/ })
        .getAttribute('href'),
    ).toBe('https://example.com/pr/1')
    expect(client.store.getState().inbox[0]?.state).toBe('read')
    expect(within(dialog).getByRole('button', { name: 'Done' })).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Snooze' })).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Ask Talos' })).toBeTruthy()
  })

  it('a javascript: or data: URL never becomes an href', async () => {
    for (const url of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>']) {
      const client = setup({ inbox: [makeItem({ title: 'Evil link' })] })
      // The protocol schema already rejects these, so inject past it the way a compromised relay could.
      client.store.setState((s) => ({ ...s, inbox: s.inbox.map((i) => ({ ...i, url })) }))
      const { container, unmount } = renderWith(<InboxScreen />, client)
      await userEvent.click(screen.getByText('Evil link'))
      await screen.findByRole('dialog')
      expect(document.body.querySelector('a[href]')).toBeNull()
      expect(container.innerHTML).not.toContain('javascript:')
      unmount()
    }
  })

  it('Ask {agent} navigates to the default thread with a "re:" draft in its composer', async () => {
    const client = setup({ inbox: [makeItem({ title: 'Invoice question' })] })
    renderWith(<InboxScreen />, client)
    await userEvent.click(screen.getByText('Invoice question'))
    await userEvent.click(await screen.findByRole('button', { name: 'Ask Talos' }))
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/t/general'))
    expect(useComposerStore.getState().prefill.general).toEqual({ text: 're: Invoice question', mode: 'append' })
  })

  it('Ask {agent} makes no thread link from an @ in the title, which someone else wrote', async () => {
    const client = setup({ inbox: [makeItem({ title: 'Fwd: @Garden plans' })] })
    renderWith(<InboxScreen />, client)
    await userEvent.click(screen.getByText('Fwd: @Garden plans'))
    await userEvent.click(await screen.findByRole('button', { name: 'Ask Talos' }))
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/t/general'))
    expect(useComposerStore.getState().prefill.general?.text).toBe('re: Fwd: @ Garden plans')
  })

  it('the composer sends to the inbox thread', async () => {
    const client = setup({ inbox: [makeItem()] })
    renderWith(<InboxScreen />, client)
    await userEvent.type(screen.getByRole('textbox', { name: 'Ask Talos about your inbox' }), 'anything urgent?')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    // the fake client signs before it records the frame, so the send lands a tick after the click (flaky under load)
    await waitFor(() => expect(client.sent.length).toBeGreaterThan(0))
    const frame = client.sent.at(-1) as Record<string, unknown>
    expect(frame.thread_id).toBe('inbox')
    expect(frame.text).toBe('anything urgent?')
  })

  it('sends one inbox message for a double click while the first send is pending', async () => {
    const client = setup()
    const gate = Promise.withResolvers<void>()
    const send = client.sendMessage.bind(client)
    const attempts = vi.spyOn(client, 'sendMessage').mockImplementation(async (args) => {
      await gate.promise
      return send(args)
    })
    renderWith(<InboxScreen />, client)
    await userEvent.type(screen.getByRole('textbox'), 'Check the queue')
    await userEvent.dblClick(screen.getByRole('button', { name: 'Send' }))
    await act(async () => {
      gate.resolve()
      await Promise.all(attempts.mock.results.map((r) => r.value))
    })
    const frames = client.sent.filter((f) => f.type === 'message' && f.text === 'Check the queue')
    expect(frames.map((f) => f.client_msg_id)).toHaveLength(1)
  })
})
