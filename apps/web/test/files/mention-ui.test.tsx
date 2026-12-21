// Mention in chat: a tap (or m) on a file row puts its path in that thread's box, and says so.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { FilesPane } from '../../src/features/files/FilesPane.tsx'
import { useFilesBrowser } from '../../src/features/files/useFilesBrowser.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  useComposerStore.setState({ prefill: {} })
})

function mount() {
  return render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={setup({})}>
        <Composer threadId="t1" placeholder="Message" />
      </ClientProvider>
    </StorageProvider>,
  )
}

describe('several mentions waiting for the chat', () => {
  it('keeps every tapped file, in order, and lands them after the draft', async () => {
    useComposerStore.getState().prefillComposer('t1', '@a.md', 'mention')
    useComposerStore.getState().prefillComposer('t1', '@b.md', 'mention')
    expect(useComposerStore.getState().prefill.t1).toEqual({ text: '@a.md @b.md', mode: 'mention' })
    mount()
    const box = (await screen.findByPlaceholderText('Message')) as HTMLTextAreaElement
    await waitFor(() => expect(box.value).toBe('@a.md @b.md '))
  })
  it('keeps a waiting mention when an Ask or append prefill comes later, and the other way round', () => {
    const s = useComposerStore.getState()
    s.prefillComposer('t1', '@a.md', 'mention')
    s.prefillComposer('t1', 'Ask', 'replace')
    expect(useComposerStore.getState().prefill.t1).toEqual({ text: 'Ask @a.md', mode: 'replace' })
    s.prefillComposer('t1', '@b.md', 'mention')
    expect(useComposerStore.getState().prefill.t1).toEqual({ text: 'Ask @a.md @b.md', mode: 'replace' })
    s.prefillComposer('t2', '@a.md', 'mention')
    s.prefillComposer('t2', 'More', 'append')
    expect(useComposerStore.getState().prefill.t2).toEqual({ text: 'More @a.md', mode: 'append' })
  })
})

const Sheet = () => <FilesPane b={useFilesBrowser('t1')} layout="sheet" />

describe('Mention in chat on a file row', () => {
  it("puts the path in that thread's box, and does not open the file", async () => {
    const client = setup()
    vi.spyOn(client.files!, 'list').mockResolvedValue({
      threadId: 't1',
      root: '/p',
      more: 0,
      path: '',
      entries: [{ kind: 'file', name: 'plan.md' }],
    } as never)
    const read = vi.spyOn(client.files!, 'read')
    renderWith(<Sheet />, client)
    await screen.findByRole('treeitem', { name: 'plan.md' })
    fireEvent.click(screen.getByRole('button', { name: 'Mention plan.md in chat' }))
    expect(useComposerStore.getState().prefill.t1).toEqual({ text: '@plan.md', mode: 'mention' })
    expect(read).not.toHaveBeenCalled()
  })
  it('keeps every file tapped, and says where the words went with a way to the chat', async () => {
    const client = setup()
    vi.spyOn(client.files!, 'list').mockResolvedValue({
      threadId: 't1',
      root: '/p',
      more: 0,
      path: '',
      entries: [
        { kind: 'file', name: 'a.md' },
        { kind: 'file', name: 'b.md' },
      ],
    } as never)
    renderWith(<Sheet />, client)
    await screen.findByRole('treeitem', { name: 'a.md' })
    fireEvent.click(screen.getByRole('button', { name: 'Mention a.md in chat' }))
    fireEvent.click(screen.getByRole('button', { name: 'Mention b.md in chat' }))
    expect(useComposerStore.getState().prefill.t1).toEqual({ text: '@a.md @b.md', mode: 'mention' })
    expect(screen.getByTestId('mention-status').textContent).toContain(
      'Will add a.md, b.md to the chat box when you open the chat.',
    )
    expect(screen.getByRole('link', { name: 'Open the chat' }).getAttribute('href')).toBe('/t/t1')
  })
  it('mentions the focused file on m, and leaves the button out of the tab order', async () => {
    const client = setup()
    vi.spyOn(client.files!, 'list').mockResolvedValue({
      threadId: 't1',
      root: '/p',
      more: 0,
      path: '',
      entries: [{ kind: 'file', name: 'plan.md' }],
    } as never)
    renderWith(<Sheet />, client)
    const row = await screen.findByRole('treeitem', { name: 'plan.md' })
    expect(row.getAttribute('aria-keyshortcuts')).toBe('m')
    expect(screen.getByRole('button', { name: 'Mention plan.md in chat' }).tabIndex).toBe(-1)
    fireEvent.keyDown(row, { key: 'm' })
    expect(useComposerStore.getState().prefill.t1).toEqual({ text: '@plan.md', mode: 'mention' })
    expect(row.getAttribute('draggable')).toBeNull()
  })
  it('shows the status outside the scrolling tree, so it is seen from any row', async () => {
    const client = setup()
    vi.spyOn(client.files!, 'list').mockResolvedValue({
      threadId: 't1',
      root: '/p',
      more: 0,
      path: '',
      entries: [{ kind: 'file', name: 'a.md' }],
    } as never)
    renderWith(<Sheet />, client)
    await screen.findByRole('treeitem', { name: 'a.md' })
    fireEvent.click(screen.getByRole('button', { name: 'Mention a.md in chat' }))
    const status = screen.getByTestId('mention-status')
    expect(status.closest('.overflow-y-auto')).toBeNull()
    expect(status.className).toContain('break-all')
  })
  it('mentions a file tapped twice once', async () => {
    const client = setup()
    vi.spyOn(client.files!, 'list').mockResolvedValue({
      threadId: 't1',
      root: '/p',
      more: 0,
      path: '',
      entries: [{ kind: 'file', name: 'a.md' }],
    } as never)
    renderWith(<Sheet />, client)
    await screen.findByRole('treeitem', { name: 'a.md' })
    fireEvent.click(screen.getByRole('button', { name: 'Mention a.md in chat' }))
    fireEvent.click(screen.getByRole('button', { name: 'Mention a.md in chat' }))
    expect(useComposerStore.getState().prefill.t1).toEqual({ text: '@a.md', mode: 'mention' })
  })
  it('the way to the chat is a Tab stop (WebKit skips a plain link)', async () => {
    const client = setup()
    vi.spyOn(client.files!, 'list').mockResolvedValue({
      threadId: 't1',
      root: '/p',
      more: 0,
      path: '',
      entries: [{ kind: 'file', name: 'a.md' }],
    } as never)
    renderWith(<Sheet />, client)
    await screen.findByRole('treeitem', { name: 'a.md' })
    fireEvent.click(screen.getByRole('button', { name: 'Mention a.md in chat' }))
    expect(screen.getByRole('link', { name: 'Open the chat' }).tabIndex).toBe(0)
  })
  it('keeps saying where the words went after a file was opened and closed on the phone', async () => {
    const client = setup()
    vi.spyOn(client.files!, 'list').mockResolvedValue({
      threadId: 't1',
      root: '/p',
      more: 0,
      path: '',
      entries: [
        { kind: 'file', name: 'a.md' },
        { kind: 'file', name: 'b.md' },
      ],
    } as never)
    vi.spyOn(client.files!, 'read').mockResolvedValue({
      threadId: 't1',
      path: 'b.md',
      kind: 'text',
      size: 2,
      mtime: '2026-11-11T10:00:00.000Z',
      text: 'hi',
      offset: 0,
      nextOffset: null,
      truncated: false,
    } as never)
    renderWith(<Sheet />, client)
    await screen.findByRole('treeitem', { name: 'a.md' })
    fireEvent.click(screen.getByRole('button', { name: 'Mention a.md in chat' }))
    fireEvent.click(screen.getByRole('treeitem', { name: 'b.md' }))
    await screen.findByTestId('files-viewer')
    fireEvent.click(screen.getByRole('button', { name: 'All files' }))
    await screen.findByRole('treeitem', { name: 'a.md' })
    expect(screen.getByTestId('mention-status').textContent).toContain('Will add a.md')
  })
})
