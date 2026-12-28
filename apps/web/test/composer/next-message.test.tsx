import { act, fireEvent, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

it('Tab and a tap fill the draft once, typing dismisses the suggestion', async () => {
  const client = setup()
  const send = vi.spyOn(client, 'sendMessage')
  const reply = client.store.getState().messages.general![0]!.id
  const text = 'Make it shorter'
  const offer = () => act(() => client.store.setState({ nextMessages: { general: { reply, text } } }))
  renderWith(<Composer threadId="general" />, client)
  await act(async () => {})
  const box = screen.getByLabelText('Message') as HTMLTextAreaElement
  offer()
  expect(screen.queryByText(text)).toBeNull()
  act(() => client.store.setState((s) => ({ config: { ...s.config!, prompt_suggestions: true } })))
  for (const key of ['Tab', 'tap', 'type']) {
    offer()
    const description = document.getElementById(box.getAttribute('aria-describedby')!)
    expect(description?.textContent).toBe(`Suggested message “${text}”. Press Tab to use it.`)
    expect(box.value).toBe('')
    if (key === 'tap') fireEvent.click(screen.getByText(text))
    else if (key === 'Tab') fireEvent.keyDown(box, { key })
    else fireEvent.change(box, { target: { value: key } })
    expect(box.value).toBe(key === 'type' ? key : text)
    fireEvent.change(box, { target: { value: '' } })
    expect(screen.queryByText(text)).toBeNull()
    expect(box.hasAttribute('aria-describedby')).toBe(false)
  }
  expect(send).not.toHaveBeenCalled()
})
