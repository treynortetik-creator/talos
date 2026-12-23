// The "Quote in chat" action on the remote terminal: it quotes the owner's selection into the draft of the thread the view
// belongs to (Main's into the thread last open), never in a shell view, and sends nothing itself.
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { QuoteInChat } from '../../src/features/terminal/remote/QuoteInChat.tsx'

afterEach(() => {
  cleanup()
  useComposerStore.setState(useComposerStore.getInitialState())
})

const add = () => screen.getByRole('button', { name: /quote in chat/i })

describe('QuoteInChat', () => {
  it('puts the selection in the target thread draft, labelled with the session, and says so', async () => {
    const onQuoted = vi.fn()
    render(<QuoteInChat target="t-1" name="Build" shell={false} text={'a\nb'} onQuoted={onQuoted} />)
    await userEvent.click(add())
    const q = useComposerStore.getState().quotes['t-1']
    expect(q).toHaveLength(1)
    expect(q?.[0]).toMatchObject({ label: 'Build · 2 lines', text: 'a\nb' })
    expect(screen.getByRole('status').textContent).toMatch(/draft/i)
    expect(onQuoted).toHaveBeenCalled()
  })
  it("sends Main's selection to the thread last open, and says what to do when there is none", async () => {
    useComposerStore.setState({ lastBox: 'general' })
    const { rerender } = render(<QuoteInChat target="main" name="Main agent" shell={false} text="x" />)
    await userEvent.click(add())
    expect(useComposerStore.getState().quotes.general).toHaveLength(1)
    useComposerStore.setState(useComposerStore.getInitialState())
    rerender(<QuoteInChat target="main" name="Main agent" shell={false} text="y" />)
    await userEvent.click(add())
    expect(useComposerStore.getState().quotes).toEqual({})
    expect(screen.getByRole('status').textContent).toMatch(/open a chat/i)
  })
})
