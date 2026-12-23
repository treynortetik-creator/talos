// The box holds something (a file in any state, quoted terminal output, a reply quote) and the owner runs a skill on it:
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { makeQuote } from '../../src/features/composer/terminalQuote.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

const reset = () =>
  useComposerStore.setState({
    chips: {},
    replyTo: {},
    prefill: {},
    dropped: {},
    sendFailure: {},
    quotes: {},
    picks: {},
  })
beforeEach(reset)
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})
const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement

async function open() {
  const client = setup({})
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <Composer threadId="general" />
      </ClientProvider>
    </StorageProvider>,
  )
  await act(() => new Promise((r) => setTimeout(r, 30))) // the inventory and the (empty) draft arrive
  return { client, send: vi.spyOn(client, 'sendMessage') }
}
const attach = () =>
  act(() =>
    useComposerStore.getState().dropFiles('general', [new File(['merged PRs'], 'prs.txt', { type: 'text/plain' })]),
  )
const ready = () => waitFor(() => expect(screen.getByTestId('chip').dataset.state).toBe('ready'))
const sentFiles = (send: Awaited<ReturnType<typeof open>>['send']) =>
  send.mock.calls.map(([m]) => ({ text: m.text, files: (m.attachments ?? []).map((a) => a.name) }))
const both = [{ text: '/release-notes', files: ['prs.txt'] }]

it('Enter on the listed skill sends the file with it', async () => {
  const { send } = await open()
  attach()
  await ready()
  await userEvent.type(box(), '/release-n')
  expect(screen.getAllByTestId('slash-option').map((o) => o.dataset.name)).toEqual(['release-notes'])
  await userEvent.keyboard('{Enter}')
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
  expect(sentFiles(send)).toEqual(both)
  expect(screen.queryByTestId('chip')).toBeNull()
  expect(box().value).toBe('')
})

it('Enter on the listed skill waits while its file is still uploading', async () => {
  const { client, send } = await open()
  vi.spyOn(client, 'uploadMedia').mockReturnValue(new Promise(() => {}))
  attach()
  await userEvent.type(box(), '/release-n')
  await userEvent.keyboard('{Enter}')
  await screen.findByText(/Waiting for the upload to finish/)
  expect(send).not.toHaveBeenCalled()
  expect(box().value).toBe('/release-notes')
})

// ---- the whole class: each thing the box can hold, picked with Enter and with a click --------------------------------

const quote = () => makeQuote('Build agent', 'error: boom') as NonNullable<ReturnType<typeof makeQuote>>
const addQuote = () => act(() => useComposerStore.getState().addQuote('general', quote()))
const failed = async (client: Awaited<ReturnType<typeof open>>['client']) => {
  vi.spyOn(client, 'uploadMedia').mockRejectedValue(new Error('no'))
  attach()
  await waitFor(() => expect(screen.getByTestId('chip').dataset.state).toBe('error'))
}
const option = (name: string) =>
  screen.getAllByTestId('slash-option').find((o) => o.dataset.name === name) as HTMLElement
const NOT_SENT = /didn't upload and was not sent/
const hows: [string, (name: string) => Promise<unknown>][] = [
  ['Enter', () => userEvent.keyboard('{Enter}')],
  ['a click', (name) => userEvent.click(option(name))],
]

for (const [how, pick] of hows) {
  it(`${how}: quoted terminal output goes out with the skill and leaves the box`, async () => {
    const { send } = await open()
    addQuote()
    await userEvent.type(box(), '/release-n')
    await pick('release-notes')
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    expect(send.mock.calls[0]?.[0].text).toBe(
      '/release-notes\n\nTerminal output, Build agent · 1 line:\n```\nerror: boom\n```',
    )
    expect(useComposerStore.getState().quotes.general ?? []).toHaveLength(0)
  })

  it(`${how}: a reply quote goes out with the skill, not with the next message`, async () => {
    const { send } = await open()
    act(() => useComposerStore.getState().setReplyTo('general', { id: 'm1', author: 'agent', excerpt: 'the plan' }))
    await userEvent.type(box(), '/release-n')
    await pick('release-notes')
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    expect(send.mock.calls[0]?.[0]).toMatchObject({ text: '/release-notes', replyTo: 'm1' })
    await waitFor(() => expect(useComposerStore.getState().replyTo.general).toBeUndefined())
  })

  it(`${how}: says when a file did not upload, and keeps it`, async () => {
    const { client, send } = await open()
    await failed(client)
    await userEvent.type(box(), '/release-n')
    await pick('release-notes')
    await waitFor(() => expect(sentFiles(send)).toEqual([{ text: '/release-notes', files: [] }]))
    await screen.findByText(NOT_SENT)
    expect(screen.getByTestId('chip').dataset.state).toBe('error')
    await waitFor(() => expect(box().value).toBe(''))
    await userEvent.click(screen.getByRole('button', { name: 'Remove prs.txt' }))
    await waitFor(() => expect(screen.queryByText(NOT_SENT)).toBeNull())
  })
}

it('built-in commands run as controls and leave a file, a quote and a failed file alone', async () => {
  const { client, send } = await open()
  const controls = () => client.sent.filter((f) => f.type === 'session.control')
  await failed(client)
  addQuote()
  await userEvent.type(box(), '/usag{Enter}')
  await waitFor(() => expect(controls()).toHaveLength(1))
  await waitFor(() => expect(box().value).toBe(''))
  expect(send).not.toHaveBeenCalled()
  expect(screen.queryByText(NOT_SENT)).toBeNull()
  expect(screen.getByTestId('chip')).toBeTruthy()
  expect(useComposerStore.getState().quotes.general).toHaveLength(1)
})

// ---- a pick that did not go out stays that pick ------------------------------------------------------------------------

// ---- a held pick that goes out takes the old error line with it ----------------------------------------------------------

it('a skill picked while a photo is still on its way waits for it, as Send does', async () => {
  const { send } = await open()
  act(() => useComposerStore.setState({ picks: { general: [{ key: 'p1', what: 'photo' }] } }))
  await userEvent.type(box(), '/release-n{Enter}')
  await screen.findByText(/Waiting for your photo\. Tap Stop/)
  expect(send).not.toHaveBeenCalled()
  expect(box().value).toBe('/release-notes')
})
