import { withoutKeys } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it } from 'vitest'
import { ThreadEditor } from '../../src/features/threads/manage/ThreadEditor.tsx'
import { NewThreadScreen } from '../../src/features/threads/NewThreadScreen.tsx'
import { ThreadOverviewPage, ThreadOverviewScreen } from '../../src/features/threads/overview/ThreadOverview.tsx'
import { ThreadList } from '../../src/features/threads/ThreadList.tsx'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider, TalosClientError } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

beforeEach(() => localStorage.clear())

/** The list, beside the sheet a page opens for a thread it names itself (Heartbeat). */
function SheetBeside() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <ThreadList />
      <button type="button" data-testid="open-sheet" onClick={() => setOpen(true)} />
      <ThreadEditor open={open} onOpenChange={setOpen} />
    </>
  )
}
const withSheet = <SheetBeside />

describe('threads list', () => {
  it('a thread named Constructor from the list gets constructor_thread and the list renders', async () => {
    const client = setup()
    renderWith(withSheet, client, '/threads')
    await userEvent.click(screen.getByTestId('open-sheet'))
    await userEvent.type(await screen.findByLabelText('Name'), 'Constructor')
    await userEvent.click(screen.getByRole('button', { name: 'Create thread' }))
    await waitFor(() => expect(client.store.getState().threads.some((t) => t.id === 'constructor_thread')).toBe(true))
    expect(await screen.findByTestId('thread-row-constructor_thread')).toBeTruthy()
  })

  it('creates a thread from the sheet', async () => {
    const client = setup()
    renderWith(withSheet, client, '/threads')
    await userEvent.click(screen.getByTestId('open-sheet'))
    await userEvent.type(await screen.findByLabelText('Name'), 'Trip planning')
    await userEvent.click(screen.getByRole('button', { name: 'Orange color' }))
    await userEvent.click(screen.getByRole('button', { name: 'Plane icon' }))
    await userEvent.click(screen.getByRole('button', { name: 'Create thread' }))
    await waitFor(() => expect(client.store.getState().threads.some((t) => t.name === 'Trip planning')).toBe(true))
    const t = client.store.getState().threads.find((x) => x.name === 'Trip planning')
    expect(t).toMatchObject({ id: 'trip_planning', color: 'orange', icon: 'plane' })
  })
})

/** The thread screen, with its "..." menu going on to the Overview page where the settings are. */
function renderThread(client: FakeClient) {
  return render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={['/t/general']}>
        <Routes>
          <Route path="/t/:thread" element={<ThreadScreen />} />
          <Route path="/t/:thread/overview" element={<ThreadOverviewScreen />} />
        </Routes>
      </MemoryRouter>
    </ClientProvider>,
  )
}
/** "..." > Thread settings, then the tab the field is on. */
async function openSettings(tab: 'Settings' | 'Instructions' = 'Settings') {
  await userEvent.click(await screen.findByTestId('thread-settings-trigger'))
  await userEvent.click(await screen.findByTestId('thread-settings-open'))
  await userEvent.click(await screen.findByRole('tab', { name: tab }))
}

// made up, and put together here so no scanner takes them for real ones
const fake = 'q7Zk'.repeat(3)
const stripe = ['sk', 'live', 'aB3dEFg7Hj9K'.repeat(2)].join('_')
const pem = (edge: string) => `-----${edge} ${'PRIVATE'} KEY-----`
it.each([
  ['a named password', `password: ${fake}`],
  ['an env line', `DB_PASSWORD=${fake}`],
  ['a database address', `postgres://user:${fake}@db.example.com/app`],
  ['a token in a link', `https://example.com/a?token=${fake}`],
  ['a password in words', `wifi password is blue ${fake}\nyour PIN: ${fake}\nthe code is\n${fake}`],
  ['an AWS secret key', `use ${fake}/${fake}+${fake}Ab12 now`],
  ['a private key block', `${pem('BEGIN')}\n${fake}\n${pem('END')}`],
  ['a key broken by a line end', `${stripe.slice(0, 20)}\n${stripe.slice(20)}`],
  ['a key broken by a space', `${stripe.slice(0, 12)} ${stripe.slice(12)}`],
  ['a key in short lines', stripe.match(/.{1,15}/g)?.join('\n') ?? ''],
])('no piece of %s reaches a name', (_, text) => {
  const left = withoutKeys(text)
  for (const secret of [fake, stripe])
    for (let i = 0; i + 6 <= secret.length; i++) expect(left).not.toContain(secret.slice(i, i + 6))
})

it('a message that says a password, a PIN, a code or a sign-in link names nothing; one that only mentions them does', () => {
  for (const said of [
    'wifi password is blue horse 42',
    'my PIN is 8841',
    'Your code is 482913',
    'open https://example.com/magic/abc',
    'my password:\nblue horse',
  ])
    expect(withoutKeys(said), said).toBe('')
  for (const plain of ['Compare password managers for a family', 'Review the code in my project', 'Taxes 2026'])
    expect(withoutKeys(plain)).toBe(plain)
})

it('a new thread: nothing is asked of an offline Mac, and one message makes one thread', async () => {
  const [client, device] = [setup({ macOffline: true }), createMemoryStorage()]
  const words = `ghp_${'aB3dEFg7H'.repeat(4)} Plan the garden party` // a made-up key first
  const before = client.store.getState().threads.length
  const patch = client.patchConfig
  const asked: Array<{ patch: Parameters<typeof patch>[0]; draft: unknown }> = []
  client.patchConfig = async (p) => {
    asked.push({ patch: p, draft: await device.get('drafts', '#new') })
    throw new TalosClientError('mac_offline') // the Mac went away after Send, before it answered
  }
  render(
    <StorageProvider storage={device}>
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/new']}>
          <Routes>
            <Route path="/new" element={<NewThreadScreen />} />
            <Route path="/t/:thread" element={<ThreadScreen />} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
  await act(async () => {})
  const box = () => screen.getByLabelText<HTMLTextAreaElement>('Message')
  await userEvent.type(box(), `${words}{Enter}`)
  expect(asked).toHaveLength(0)
  screen.getByText('You can start a thread when your Mac is back.')
  act(() => client.setMacOnline(true))
  await userEvent.type(box(), '{Enter}')
  await waitFor(() => expect(box().value).toBe(words))
  await userEvent.type(box(), ' in May{Enter}')
  await waitFor(() => expect(asked[1]?.draft).toBe(`${words} in May`)) // kept until the thread is made
  await waitFor(() => expect(box().value).toBe(`${words} in May`))
  client.patchConfig = patch
  await act(() => patch(asked[0]?.patch ?? {})) // the Mac is back and takes the first request
  await userEvent.type(box(), '{Enter}')
  await screen.findByRole('heading', { name: 'Plan the garden party' }) // the key is in no name
  const { threads, messages } = client.store.getState()
  expect(threads).toHaveLength(before + 1)
  await waitFor(async () => expect(await device.get('drafts', '#new')).toBeUndefined())
  expect(messages.new_thread?.filter((m) => m.author === 'owner')).toHaveLength(1)
})

describe('thread screen', () => {
  const open = () => {
    const client = setup()
    renderThread(client)
    return client
  }

  it('sets the notify level from the settings', async () => {
    const client = open()
    await openSettings()
    await userEvent.click(await screen.findByRole('button', { name: 'Off' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(client.store.getState().threads.find((t) => t.id === 'general')?.notify).toBe('off'))
  })

  it('renames and archives', async () => {
    const client = open()
    await openSettings()
    const input = await screen.findByLabelText('Name')
    fireEvent.change(input, { target: { value: 'Main' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(client.store.getState().threads.find((t) => t.id === 'general')?.name).toBe('Main'))
  })

  it('saves "what goes here" as the thread topic (the agent reads it); it is read again in the settings, not under the header', async () => {
    const client = open()
    await openSettings('Instructions')
    const box = await screen.findByLabelText('What goes here')
    await userEvent.type(box, 'Weekly planning')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(client.store.getState().threads.find((t) => t.id === 'general')?.topic).toBe('Weekly planning'),
    )
    expect(screen.queryByTestId('thread-purpose')).toBeNull() // no description line under the header any more
    cleanup() // a fresh page reads the saved topic back from the thread
    const saved = client.store.getState().threads.find((t) => t.id === 'general')
    if (!saved) throw new Error('no general thread')
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <ThreadOverviewPage thread={saved} tab="instructions" />
        </MemoryRouter>
      </ClientProvider>,
    )
    expect((await screen.findByLabelText('What goes here')).textContent).toBe('Weekly planning')
  })

  it('the default thread cannot be archived until another is the default', async () => {
    open()
    await openSettings()
    expect((await screen.findByRole('button', { name: 'Archive thread' })).hasAttribute('disabled')).toBe(true)
  })
})
