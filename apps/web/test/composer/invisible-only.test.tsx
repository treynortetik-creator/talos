// A draft made only of zero-width characters looks empty, so Send stays off and Enter sends nothing (#1817).
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

afterEach(cleanup)

const INVISIBLE = '\u200b\u200c\u200d\u2060\ufeff'

describe('a draft of only invisible characters', () => {
  it('keeps Send disabled and Enter sends nothing', async () => {
    const client = createFakeClient()
    const send = vi.spyOn(client, 'sendMessage').mockResolvedValue({ clientMsgId: 'x', state: 'sent' })
    render(
      <ClientProvider client={client}>
        <Composer threadId="invisible-1" />
      </ClientProvider>,
    )
    const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
    await userEvent.click(box)
    await userEvent.paste(INVISIBLE)
    expect(box.value).toBe(INVISIBLE)
    expect(screen.getByRole('button', { name: /send/i }).getAttribute('aria-disabled')).toBe('true')
    await userEvent.keyboard('{Enter}')
    expect(send).not.toHaveBeenCalled()
  })

  it('still sends real words that carry an invisible character', async () => {
    const client = createFakeClient()
    const send = vi.spyOn(client, 'sendMessage').mockResolvedValue({ clientMsgId: 'x', state: 'sent' })
    render(
      <ClientProvider client={client}>
        <Composer threadId="invisible-2" />
      </ClientProvider>,
    )
    const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
    await userEvent.click(box)
    await userEvent.paste(`hi\u200b`)
    await userEvent.keyboard('{Enter}')
    expect(send).toHaveBeenCalledTimes(1)
  })
})
