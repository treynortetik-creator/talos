// While a waiting message is edited, the box holds that message's words. A skill picked there (Enter, a tap on its row) is its
// new words, as with the Send button: never a second message beside the old one.
import { WAITING_EDIT_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { useWaitingEditStore } from '../../src/features/threads/waitingEditStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useComposerStore.setState(useComposerStore.getInitialState(), true)
  useWaitingEditStore.setState(useWaitingEditStore.getInitialState(), true)
})
const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
async function open(file = false) {
  const client = setup({})
  client.store.setState((s) => ({
    presence: { ...s.presence, features: [...(s.presence.features ?? []), WAITING_EDIT_FEATURE] },
  }))
  const replace = vi.fn(async () => ({ outcome: 'done', items: [] }))
  Object.assign(client, {
    waiting: { list: async () => ({ items: [{ messageId: 'm1', editable: true }] }), replace, withdraw: vi.fn() },
  })
  const send = vi.spyOn(client, 'sendMessage')
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <Composer threadId="general" />
      </ClientProvider>
    </StorageProvider>,
  )
  await act(() => new Promise((r) => setTimeout(r, t(30))))
  await act(async () => useWaitingEditStore.getState().setEdit('general', { id: 'm1', was: 'book the hotel' }))
  if (file) {
    act(() => useComposerStore.getState().dropFiles('general', [new File(['x'], 'a.txt', { type: 'text/plain' })]))
    await waitFor(() => expect(screen.getByTestId('chip').dataset.state).toBe('ready'))
  }
  return { client, send, replace }
}
const out = async (send: { mock: { calls: unknown[][] } }, replace: { mock: { calls: unknown[][] } }) => {
  await act(() => new Promise((r) => setTimeout(r, t(120))))
  return {
    changed: replace.mock.calls.map((c) => c.slice(0, 3)),
    sent: send.mock.calls.map((c) => (c[0] as { text: string }).text),
    editing: useWaitingEditStore.getState().edits.general !== undefined,
    box: box().value,
  }
}
const want = { changed: [['general', 'm1', '/release-notes']], sent: [], editing: false, box: '' }
it('Enter changes it too', async () => {
  const { send, replace } = await open()
  await userEvent.type(box(), '/release-notes')
  await userEvent.keyboard('{Enter}')
  expect(await out(send, replace)).toEqual(want)
})
it('the agent took it first: the words stay, and the next Enter sends them once', async () => {
  const { send, replace } = await open()
  replace.mockResolvedValueOnce({ outcome: 'taken', items: [] })
  await userEvent.type(box(), '/release-notes')
  await userEvent.keyboard('{Enter}')
  expect(await out(send, replace)).toEqual({ ...want, box: '/release-notes' })
  await userEvent.keyboard('{Enter}')
  expect(await out(send, replace)).toEqual({ ...want, sent: ['/release-notes'] })
})
it('Cancel sends nothing, and a skill picked after it is a new message', async () => {
  const { send, replace } = await open()
  await userEvent.type(box(), '/release-notes')
  await userEvent.keyboard('{Escape}')
  await userEvent.keyboard('{Escape}')
  expect(await out(send, replace)).toEqual({ changed: [], sent: [], editing: false, box: '' })
  await userEvent.type(box(), '/release-notes')
  await userEvent.keyboard('{Enter}')
  expect(await out(send, replace)).toEqual({ changed: [], sent: ['/release-notes'], editing: false, box: '' })
})
it('picked while its file uploads, then edited: goes as it reads now', async () => {
  const { client, send, replace } = await open()
  act(() => useWaitingEditStore.setState(useWaitingEditStore.getInitialState(), true))
  let done: (v: unknown) => void = () => {}
  const real = client.uploadMedia.bind(client)
  vi.spyOn(client, 'uploadMedia').mockImplementation(
    ((...a: Parameters<typeof real>) => new Promise((r) => (done = () => r(real(...a))))) as never,
  )
  act(() => useComposerStore.getState().dropFiles('general', [new File(['x'], 'a.txt', { type: 'text/plain' })]))
  await userEvent.type(box(), '/release-notes')
  await userEvent.keyboard('{Enter}')
  expect((await out(send, replace)).sent).toEqual([])
  await userEvent.type(box(), ' for May')
  await act(async () => done(0))
  await waitFor(() => expect(screen.getByTestId('chip').dataset.state).toBe('ready'))
  await userEvent.keyboard('{Enter}')
  expect(await out(send, replace)).toEqual({ changed: [], sent: ['/release-notes for May'], editing: false, box: '' })
})
