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
  it("a file with a thread's name goes in as code, not as a link to that thread", async () => {
    const client = setup()
    const name = client.store.getState().threads.find((t) => !t.archived)?.name ?? ''
    vi.spyOn(client.files!, 'list').mockResolvedValue({
      threadId: 't1',
      root: '/p',
      more: 0,
      path: '',
      entries: [{ kind: 'file', name }],
    } as never)
    renderWith(<Sheet />, client)
    await screen.findByRole('treeitem', { name })
    fireEvent.click(screen.getByRole('button', { name: `Mention ${name} in chat` }))
    expect(useComposerStore.getState().prefill.t1?.text).toBe(`\`${name}\``)
  })
})
