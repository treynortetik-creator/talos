import { act, fireEvent, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

it('Tab fills the draft once, typing dismisses the suggestion', async () => {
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
  offer()
  fireEvent.keyDown(box, { key: 'Tab' })
  expect(box.value).toBe(text)
  fireEvent.change(box, { target: { value: '' } })
  offer()
  fireEvent.change(box, { target: { value: 'mine' } })
  expect(box.value).toBe('mine')
  expect(screen.queryByText(text)).toBeNull()
  expect(send).not.toHaveBeenCalled()
})
