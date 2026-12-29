import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { InboxScreen } from '../../src/features/inbox/InboxScreen.tsx'
import { makeItem, renderWith, setup } from '../cards/helpers.tsx'

const XSS = '<img src=x onerror=alert(1)> **bold** [x](javascript:alert(1)) <script>alert(2)</script>'

describe('InboxScreen', () => {
  it('an event title with <img onerror> and markdown renders as literal text', () => {
    const client = setup({ inbox: [makeItem({ title: XSS, summary: XSS })] })
    const { container } = renderWith(<InboxScreen />, client)
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('strong')).toBeNull()
    expect(container.querySelector('a')).toBeNull()
    expect(screen.getAllByText(XSS, { selector: 'span' })).toHaveLength(2) // title and summary, as text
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

  it('Ask {agent} makes no thread link from an @ in the title, which someone else wrote', async () => {
    const client = setup({ inbox: [makeItem({ title: 'Fwd: @Garden plans' })] })
    renderWith(<InboxScreen />, client)
    await userEvent.click(screen.getByText('Fwd: @Garden plans'))
    await userEvent.click(await screen.findByRole('button', { name: 'Ask Talos' }))
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/t/general'))
    expect(useComposerStore.getState().prefill.general?.text).toBe('re: Fwd: @ Garden plans')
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
