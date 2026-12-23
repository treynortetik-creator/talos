// A file whose upload ends while the owner looks at another thread is "ready" in the draft, but its reference was never stored:
// after a restart the caption came back without the file.
import { AttachmentRef, type AttachmentRefT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { removeChip, resetComposer, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

const reset = () => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {}, sendFailure: {} })
beforeEach(reset)
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})
const flush = () => act(async () => {})
const names = () => screen.queryAllByTestId('chip').map((c) => `${c.dataset.state} ${c.textContent}`)
async function open(storage: Storage, thread: string, client = setup({})) {
  const view = render(
    <StorageProvider storage={storage}>
      <ClientProvider client={client}>
        <Composer key={thread} threadId={thread} placeholder="Message" />
      </ClientProvider>
    </StorageProvider>,
  )
  await flush()
  await flush()
  return view
}
const REF: AttachmentRefT = AttachmentRef.parse({
  media_id: 'md_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  kind: 'file',
  mime: 'application/pdf',
  name: 'contract.pdf',
  size: 8,
  sha256: 'a'.repeat(64),
})

/** Attaches contract.pdf with a caption; the upload is still running. */
async function uploading(storage: Storage) {
  const client = setup({})
  let done: (r: AttachmentRefT) => void = () => {}
  vi.spyOn(client, 'uploadMedia').mockReturnValue(new Promise((r) => (done = r)))
  const first = await open(storage, 'general', client)
  fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Please check this contract' } })
  act(() => useComposerStore.getState().dropFiles('general', [new File(['contract'], 'contract.pdf')]))
  await waitFor(() => expect(names()[0]).toContain('uploading'))
  return { client, first, done: () => done(REF) }
}
/** The owner opens another thread while it uploads, and the upload then ends. */
async function uploadEndsAway(storage: Storage) {
  const { client, first, done } = await uploading(storage)
  first.unmount()
  const other = await open(storage, 'reports', client)
  done()
  await flush()
  await flush()
  expect(useComposerStore.getState().chips.general?.[0]?.state).toBe('ready')
  return { other, client }
}
async function restart(storage: Storage) {
  cleanup()
  reset()
  await open(storage, 'general')
  await waitFor(() =>
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('Please check this contract'),
  )
  await flush()
}

it('the owner comes back, sees the file ready, and it survives a restart', async () => {
  const storage = createMemoryStorage()
  const { other, client } = await uploadEndsAway(storage)
  other.unmount()
  await open(storage, 'general', client)
  expect(names()[0]).toContain('ready contract.pdf')
  await restart(storage)
  expect(names()).toEqual(['ready contract.pdf'])
})

it('it survives a restart from the other thread too', async () => {
  const storage = createMemoryStorage()
  await uploadEndsAway(storage)
  await restart(storage)
  expect(names()).toEqual(['ready contract.pdf'])
})

it('files of a send that failed after the owner left survive a restart', async () => {
  const storage = createMemoryStorage()
  const { client, first, done } = await uploading(storage)
  done()
  await waitFor(() => expect(names()[0]).toContain('ready'))
  let fail: (e: Error) => void = () => {}
  vi.spyOn(client, 'sendMessage').mockReturnValue(new Promise((_, no) => (fail = no)))
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await flush()
  first.unmount()
  const other = await open(storage, 'reports', client)
  fail(new Error('could not be queued'))
  await flush()
  other.unmount()
  const back = await open(storage, 'general', client)
  expect(names()).toEqual(['ready contract.pdf'])
  await act(() => new Promise((r) => setTimeout(r, t(350))))
  back.unmount()
  await restart(storage)
  expect(names()).toEqual(['ready contract.pdf'])
})

// The stored list is read when a thread opens. Leaving before that read ends must not turn the saving off.

/** The app's one box: the thread changes under it without a remount, as in ThreadScreen. */
function app(storage: Storage, client: ReturnType<typeof setup>, first: string) {
  const ui = (thread: string) => (
    <StorageProvider storage={storage}>
      <ClientProvider client={client}>
        <Composer threadId={thread} placeholder="Message" />
      </ClientProvider>
    </StorageProvider>
  )
  const view = render(ui(first))
  return { go: (thread: string) => view.rerender(ui(thread)) }
}
/** A store whose reads of general's files wait at a gate while it is shut. */
function gated(base = createMemoryStorage()) {
  let shut = false
  let broken = false
  let waiting: (() => void)[] = []
  const storage: Storage = {
    ...base,
    get: (async (store: Parameters<Storage['get']>[0], key: string) => {
      if (key === 'refs:general' && shut) await new Promise<void>((r) => waiting.push(r))
      if (key === 'refs:general' && broken) throw new Error('store not readable')
      return base.get(store, key)
    }) as Storage['get'],
  }
  const release = async () => {
    shut = false
    for (const r of waiting) r()
    waiting = []
    await flush()
    await flush()
  }
  return { base, storage, release, shut: () => (shut = true), fail: () => (broken = true) }
}
const OLD: AttachmentRefT = { ...REF, media_id: 'md_01ARZ3NDEKTSV4RRFFQ69G5FAW', name: 'old.pdf' }
const OLD_AT = Date.now() - 86_400_000
const seedOld = async (s: Storage) => {
  await s.put('drafts', 'refs:general', [OLD])
  await s.put('drafts', 'refs-at:general', { [OLD.media_id]: OLD_AT })
}
const storedNames = async (s: Storage) =>
  ((await s.get<AttachmentRefT[]>('drafts', 'refs:general')) ?? []).map((r) => r.name)
const chip = (ref: AttachmentRefT) => ({ key: ref.name, name: ref.name, state: 'ready' as const, ref, progress: 1 })
const setChips = (refs: AttachmentRefT[]) => act(() => useComposerStore.getState().setChips('general', refs.map(chip)))
/** An upload into general the test ends itself. */
function pendingUpload() {
  const client = setup({})
  let done: (r: AttachmentRefT) => void = () => {}
  vi.spyOn(client, 'uploadMedia').mockReturnValue(new Promise((r) => (done = r)))
  const drop = () =>
    act(async () => useComposerStore.getState().dropFiles('general', [new File(['contract'], 'contract.pdf')]))
  return { client, drop, done: () => act(async () => done(REF)) }
}

it.each(['before', 'after'])(
  'passing through the thread faster than its list is read: the upload ends %s the read',
  async (when) => {
    const g = gated()
    const u = pendingUpload()
    const a = app(g.storage, u.client, 'general')
    await flush()
    await u.drop()
    a.go('reports')
    await flush()
    g.shut()
    a.go('general')
    await flush()
    a.go('reports')
    await flush()
    if (when === 'before') await u.done()
    await g.release()
    if (when === 'after') await u.done()
    expect(await storedNames(g.base)).toEqual(['contract.pdf'])
  },
)

it.each(['before', 'after'])(
  'a thread left before its first read ends keeps the old file, its time, and the upload that ends %s the read',
  async (when) => {
    const g = gated()
    await seedOld(g.base)
    g.shut()
    const u = pendingUpload()
    const a = app(g.storage, u.client, 'general')
    await flush()
    await u.drop()
    a.go('reports')
    await flush()
    if (when === 'before') await u.done()
    expect(await storedNames(g.base)).toEqual(['old.pdf']) // nothing is written over a list not read yet
    await g.release()
    if (when === 'after') await u.done()
    expect(await storedNames(g.base)).toEqual(['old.pdf', 'contract.pdf'])
    expect(await g.base.get('drafts', 'refs-at:general')).toMatchObject({ [OLD.media_id]: OLD_AT })
  },
)

it('a file removed during a read that a second visit replaces does not come back', async () => {
  const g = gated()
  await seedOld(g.base)
  setChips([OLD])
  g.shut()
  const a = app(g.storage, setup({}), 'general')
  await flush()
  act(() => removeChip('general', OLD.name))
  a.go('reports')
  await flush()
  a.go('general')
  await flush()
  await g.release()
  expect(names()).toEqual([])
  expect(await storedNames(g.base)).toEqual([])
})

it('a file that becomes ready in the same moment the thread is left is stored', async () => {
  const g = gated()
  const a = app(g.storage, setup({}), 'general')
  await flush()
  act(() => {
    useComposerStore.getState().setChips('general', [chip(REF)])
    a.go('reports')
  })
  await flush()
  expect(await storedNames(g.base)).toEqual(['contract.pdf'])
})

it('a session that ends during the read stores and shows nothing afterwards', async () => {
  const g = gated()
  await seedOld(g.base)
  g.shut()
  const a = app(g.storage, setup({}), 'general')
  await flush()
  a.go('reports')
  await flush()
  act(() => resetComposer())
  await g.base.clear('drafts')
  await g.release()
  setChips([REF])
  expect(useComposerStore.getState().chips.general?.map((c) => c.name)).toEqual(['contract.pdf'])
  expect(await g.base.get('drafts', 'refs:general')).toBeUndefined()
})

it.each([
  ['open', false],
  ['left during the read', true],
])('a stored list that can not be read is not emptied by leaving the thread (%s)', async (_n, early) => {
  const g = gated()
  await seedOld(g.base)
  g.fail()
  if (early) g.shut()
  setChips([])
  const a = app(g.storage, setup({}), 'general')
  await flush()
  a.go('reports')
  await flush()
  await g.release()
  expect(await storedNames(g.base)).toEqual(['old.pdf'])
})
