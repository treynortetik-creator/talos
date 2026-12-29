import { act, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { UnderRow } from '../../src/features/threads/MessageView.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

it('shows a clock instead of a check while a photo is still on the device', async () => {
  const client = setup()
  const waitingFiles = { photo: new File(['pic'], 'photo.jpg', { type: 'image/jpeg' }) }
  const { clientMsgId } = await client.sendMessage({ threadId: 'general', text: '', waitingFiles })
  const m = client.store.getState().messages.general!.find((row) => row.id === clientMsgId)!
  renderWith(<UnderRow m={m} actionable={false} />, client)
  expect(screen.getByLabelText('Waiting to send')).toBeTruthy()
  expect(screen.queryByLabelText('Sent')).toBeNull()
  act(() => client.store.setState({ waitingFiles: {} }))
  expect(screen.getByLabelText('Sent')).toBeTruthy()
})
