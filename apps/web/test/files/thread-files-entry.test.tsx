// Where Thread files is offered: the sidebar, the phone menu, and each thread's settings sheet, which opens that thread's
// folder (/files?t=<id>). A Mac that does not list folders (no files/1) is offered none of them.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, MemoryRouter, RouterProvider, useLocation, useNavigate } from 'react-router'
import { afterEach, describe, expect, it, onTestFinished } from 'vitest'
import { ThreadFilesScreen } from '../../src/features/files/ThreadFiles.tsx'
import { PhoneChrome } from '../../src/features/phone/PhoneChrome.tsx'
import { usePhonePanel } from '../../src/features/phone/phoneStore.ts'
import { Sidebar } from '../../src/features/threads/Nav.tsx'
import { ThreadOverviewPage } from '../../src/features/threads/overview/ThreadOverview.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  usePhonePanel.setState({ open: null })
})

function Where() {
  const l = useLocation()
  return <p data-testid="where">{l.pathname + l.search}</p>
}

function Back() {
  const navigate = useNavigate()
  return (
    <button type="button" onClick={() => navigate(-1)}>
      Browser Back
    </button>
  )
}

/** The fake Mac with files/1 taken out of its hello. */
function withoutFiles(c: FakeClient): FakeClient {
  const p = c.store.getState().presence
  if (!p) throw new Error('no presence')
  c.store.setState({ presence: { ...p, features: (p.features ?? []).filter((f) => f !== 'files/1') } })
  return c
}

function sheet(c: FakeClient) {
  const thread = c.store.getState().threads.find((t) => t.id === 'general')
  if (!thread) throw new Error('no general thread')
  return render(
    <ClientProvider client={c}>
      <MemoryRouter initialEntries={['/t/general']}>
        <ThreadOverviewPage thread={thread} tab="settings" />
        <Where />
      </MemoryRouter>
    </ClientProvider>,
  )
}

function setLayout(layout: 'phone' | 'wide') {
  const was = window.matchMedia
  window.matchMedia = ((q: string) => ({
    matches: q.includes(layout === 'wide' ? 'min-width: 768px' : 'max-width: 767px'),
    media: q,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia
  onTestFinished(() => {
    window.matchMedia = was
  })
}

async function openFolder(layout: 'phone' | 'wide') {
  setLayout(layout)
  const client = setup({
    files: { root: '/project', files: { 'ملاحظات-🌙.txt': 'First file', 'other.txt': 'Second file' } },
  })
  const router = createMemoryRouter([{ path: '/files', element: <ThreadFilesScreen /> }], {
    initialEntries: ['/files'],
  })
  render(
    <ClientProvider client={client}>
      <RouterProvider router={router} />
    </ClientProvider>,
  )
  await userEvent.click(screen.getByRole('link', { name: 'General folder' }))
  return router
}

describe('Thread files entry points', () => {
  it('Back from a phone preview returns to the folder before leaving it', async () => {
    const router = await openFolder('phone')
    const file = { name: 'ملاحظات-🌙.txt' }
    await userEvent.click(await screen.findByRole('treeitem', file))
    expect(screen.getByTestId('files-viewer').textContent).toContain('First file')
    expect(screen.getByRole('button', { name: 'All files' })).toBeTruthy()

    await act(() => router.navigate(-1))
    expect(router.state.location.search).toBe('?t=general')
    expect(screen.getByRole('treeitem', file)).toBeTruthy()
    expect(screen.getByRole('treeitem', { name: 'other.txt' })).toBeTruthy()

    await act(() => router.navigate(1))
    expect(screen.getByTestId('files-viewer').textContent).toContain('First file')
    await userEvent.click(screen.getByRole('button', { name: 'All files' }))
    expect(screen.getByRole('treeitem', file)).toBeTruthy()
    await act(() => router.navigate(-1))
    expect(screen.getByRole('link', { name: 'General folder' })).toBeTruthy()
  })

  it('opening a file beside the tree on a wide screen adds no Back step', async () => {
    const router = await openFolder('wide')
    await userEvent.click(await screen.findByRole('treeitem', { name: 'other.txt' }))
    expect(screen.getByTestId('files-viewer').textContent).toContain('Second file')
    expect(screen.getByRole('tree')).toBeTruthy()
    await act(() => router.navigate(-1))
    expect(screen.getByRole('link', { name: 'General folder' })).toBeTruthy()
  })

  it("the thread settings sheet opens that thread's folder", async () => {
    const view = sheet(setup())
    await userEvent.click(await view.findByRole('button', { name: 'Thread files' }))
    expect(screen.getByTestId('where').textContent).toBe('/files?t=general')
  })

  it('the sidebar links to /files', async () => {
    renderWith(<Sidebar />, setup(), '/', '/')
    fireEvent.keyDown(screen.getByRole('button', { name: /^Settings/ }), { key: 'ArrowUp' }) // opens the sidebar's menu
    expect((await screen.findByRole('menuitem', { name: 'Thread files' })).getAttribute('href')).toBe('/files')
  })

  it('the phone menu links to /files', async () => {
    setLayout('phone')
    usePhonePanel.setState({ open: 'menu', path: '/', thread: null })
    renderWith(<PhoneChrome />, setup(), '/', '/')
    const menu = await screen.findByTestId('phone-menu')
    expect(within(menu).getByRole('link', { name: 'Thread files' }).getAttribute('href')).toBe('/files')
  })

  it('a Mac without thread folders is offered none of them', async () => {
    const view = sheet(withoutFiles(setup()))
    await view.findByRole('button', { name: 'Search this thread' })
    expect(view.queryByRole('button', { name: 'Thread files' })).toBeNull()
    cleanup()
    renderWith(<Sidebar />, withoutFiles(setup()), '/', '/')
    fireEvent.keyDown(screen.getByRole('button', { name: /^Settings/ }), { key: 'ArrowUp' }) // opens the sidebar's menu
    await screen.findByRole('menuitem', { name: 'Nyx' })
    expect(screen.queryByRole('menuitem', { name: 'Thread files' })).toBeNull()
  })

  it('after a reload, before the Mac has said what it can do, the screen waits instead of saying it does not share folders', async () => {
    const c = setup()
    c.store.setState({ presence: { bridge_online: false }, readySeq: 0 } as never)
    renderWith(<ThreadFilesScreen />, c, '/files', '/files')
    expect((await screen.findByTestId('thread-files-loading')).textContent).toBe('Loading…')
    expect(screen.queryByTestId('thread-files-off')).toBeNull()
  })

  it("an opened folder's name is its heading, and it takes focus", async () => {
    renderWith(<ThreadFilesScreen />, setup(), '/files?t=general', '/files')
    const h = await screen.findByRole('heading', { name: 'General folder', level: 2 })
    expect(document.activeElement).toBe(h)
  })

  it("an archived thread's settings sheet offers no Thread files", async () => {
    const c = setup()
    const t = c.store.getState().threads.find((x) => x.id === 'general')
    if (!t) throw new Error('no general thread')
    c.store.setState({
      threads: c.store.getState().threads.map((x) => (x.id === 'general' ? { ...x, archived: true } : x)),
    })
    const view = render(
      <ClientProvider client={c}>
        <MemoryRouter initialEntries={['/t/general']}>
          <ThreadOverviewPage thread={{ ...t, archived: true }} tab="settings" />
        </MemoryRouter>
      </ClientProvider>,
    )
    await view.findByRole('button', { name: 'Search this thread' })
    expect(view.queryByRole('button', { name: 'Thread files' })).toBeNull()
  })

  it('shows the partial listing notice for an expanded subfolder', async () => {
    const { FILES_WORDING } = await import('@talos-app/protocol')
    const c = setup()
    Object.defineProperty(c, 'files', {
      configurable: true,
      value: {
        ...c.files,
        list: async (threadId: string, path: string) => ({
          threadId,
          root: '/project',
          path,
          more: 0,
          partial: path === 'docs',
          entries: path ? [{ name: 'notes.txt', kind: 'file' }] : [{ name: 'docs', kind: 'dir' }],
        }),
      },
    })
    renderWith(<ThreadFilesScreen />, c, '/files?t=general', '/files')
    fireEvent.click(await screen.findByRole('treeitem', { name: 'docs' }))
    await screen.findByRole('treeitem', { name: 'notes.txt' })
    expect(screen.queryByText(FILES_WORDING.partial)).toBeTruthy()
  })

  it('offers a phone file-picker upload into the folder of the file on view', async () => {
    const was = window.matchMedia
    window.matchMedia = ((media: string) => ({
      media,
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia
    onTestFinished(() => {
      window.matchMedia = was
    })
    renderWith(<ThreadFilesScreen />, setup(), '/files?t=general', '/files')
    expect(await screen.findByRole('button', { name: 'Upload a file to this folder' })).toBeTruthy()
    fireEvent.click(await screen.findByRole('treeitem', { name: 'docs' }))
    fireEvent.click(await screen.findByRole('treeitem', { name: 'notes.txt' }))
    await screen.findByText('Plain notes.')
    const target = screen.queryByRole('button', { name: 'Upload a file to docs' })
    fireEvent.click(screen.getByRole('button', { name: 'All files' }))
    expect(await screen.findByRole('button', { name: 'Upload a file to this folder' })).toBeTruthy()
    expect(target).toBeTruthy()
  })

  it('returns to the previous screen on Back after leaving a folder via All thread files', async () => {
    render(
      <ClientProvider client={setup()}>
        <MemoryRouter initialEntries={['/t/general', '/files']} initialIndex={1}>
          <ThreadFilesScreen />
          <Where />
          <Back />
        </MemoryRouter>
      </ClientProvider>,
    )
    fireEvent.click(await screen.findByRole('link', { name: 'General folder' }))
    expect(screen.getByTestId('where').textContent).toBe('/files?t=general')
    fireEvent.click(screen.getByRole('link', { name: 'All thread files' }))
    expect(screen.getByTestId('where').textContent).toBe('/files')
    await userEvent.click(screen.getByRole('button', { name: 'Browser Back' }))
    expect(screen.getByTestId('where').textContent).toBe('/t/general')
  })
})
