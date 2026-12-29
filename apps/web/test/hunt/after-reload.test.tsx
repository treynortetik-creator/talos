import {
  AGENTS_MD_FEATURE,
  AGENTS_MD_WORDING,
  AgentConfig,
  AttachmentRef,
  type AttachmentRefT,
  Thread,
} from '@talos-app/protocol'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { INSTRUCTIONS_TEXT } from '../../src/features/thread-sessions/Instructions.tsx'
import { ThreadOverviewPage } from '../../src/features/threads/overview/ThreadOverview.tsx'
import { ClientProvider, TalosClientError } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

// A file whose upload ends while the owner looks at another thread is "ready" in the draft, but its reference was never stored:
// after a restart the caption came back without the file.
describe('upload finished away saved', () => {
  const reset = () => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {}, sendFailure: {} })
  beforeEach(reset)
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })
  const flush = () => act(async () => {})
  const REF: AttachmentRefT = AttachmentRef.parse({
    media_id: 'md_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    kind: 'file',
    mime: 'application/pdf',
    name: 'contract.pdf',
    size: 8,
    sha256: 'a'.repeat(64),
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
  const setChips = (refs: AttachmentRefT[]) =>
    act(() => useComposerStore.getState().setChips('general', refs.map(chip)))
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
})

// Unsaved AGENTS.md words in a thread's Instructions tab, when the owner looks at another tab and comes back.
describe('agents md draft tabs', () => {
  const WORDS = 'Twenty minutes of careful rules'

  function open(text = '# Old\n') {
    const thread = Thread.parse({
      id: 'work',
      name: 'Work',
      kind: 'fixed',
      order: 2,
      notify: 'all',
      archived: false,
      created_at: '2026-10-28T00:00:00.000Z',
      session: 'dedicated',
      session_opts: { cwd: '/home/alex/work' },
    })
    const client = setup({ agentsMd: { files: { [thread.id]: text } } })
    client.store.setState((s) => ({
      config: AgentConfig.parse({
        ...s.config,
        dedicated: { enabled: true },
        threads: [...(s.config?.threads ?? []), thread],
      }),
      threads: [...s.threads, thread],
      presence: { ...s.presence, features: [...(s.presence.features ?? []), AGENTS_MD_FEATURE] },
    }))
    renderWith(<ThreadOverviewPage thread={thread} tab="instructions" />, client)
    return { client, thread, user: userEvent.setup() }
  }

  type User = ReturnType<typeof userEvent.setup>
  const edit = async (user: User) => {
    await user.click(screen.getByRole('button', { name: INSTRUCTIONS_TEXT.edit }))
    return (await screen.findByRole('textbox', { name: 'Instructions' })) as HTMLTextAreaElement
  }
  const box = () => screen.getByRole('textbox', { name: 'Instructions' }) as HTMLTextAreaElement
  const go = (user: User, name: string) => user.click(screen.getByRole('tab', { name }))

  it('still refuses a save over a file that changed on the Mac while another tab was open, and keeps the words', async () => {
    const { client, thread, user } = open()
    await user.type(await edit(user), WORDS)
    await go(user, 'Tools')
    client.fakeAgentsMd.changeOnMac(thread.id, '# The agent wrote this\n')
    await go(user, 'Instructions')
    await user.click(screen.getByRole('button', { name: INSTRUCTIONS_TEXT.save }))
    expect((await screen.findByRole('alert')).textContent).toContain(AGENTS_MD_WORDING.conflict)
    expect(client.fakeAgentsMd.onMac(thread.id)).toBe('# The agent wrote this\n')
    // the refusal and the words both outlast another look elsewhere, and Reload shows the Mac's text beside them
    await go(user, 'Tools')
    await go(user, 'Instructions')
    await user.click(screen.getByRole('button', { name: INSTRUCTIONS_TEXT.reload }))
    expect((await screen.findByTestId('instructions-mac-text')).textContent).toBe('# The agent wrote this\n')
    expect(box().value).toBe(`# Old\n${WORDS}`)
  })

  /** Holds a `read` or `write` on its way to the Mac until the returned function lets it through and it is answered. */
  function hold(client: ReturnType<typeof open>['client'], call: 'read' | 'write') {
    const fake = client.fakeAgentsMd
    const real = fake[call].bind(fake) as (...args: unknown[]) => Promise<never>
    let send = () => {}
    const sent = new Promise<void>((resolve) => {
      send = resolve
    })
    let answered: Promise<unknown> = Promise.resolve()
    fake[call] = (...args: unknown[]) => {
      const answer = sent.then(() => real(...args))
      answered = answer.catch(() => {})
      return answer
    }
    return () =>
      act(async () => {
        send()
        await answered
      })
  }
  const clickSave = (user: User) => user.click(screen.getByRole('button', { name: INSTRUCTIONS_TEXT.save }))
  const MACS = '# The agent wrote this\n'

  it('keeps words typed while a save was being sent, when it ends with another tab open', async () => {
    const { client, thread, user } = open()
    await user.type(await edit(user), WORDS)
    const send = hold(client, 'write')
    await clickSave(user)
    await user.type(box(), ' and more')
    await go(user, 'Tools')
    await send()
    await go(user, 'Instructions')
    expect(client.fakeAgentsMd.onMac(thread.id)).toBe(`# Old\n${WORDS}`)
    expect(box().value).toBe(`# Old\n${WORDS} and more`)
  })

  /** The Mac answers reads with "too large" (no text, no revision) and refuses saves with it, as the bridge does, while `on` is true. */
  function tooLargeOnMac(client: ReturnType<typeof open>['client']) {
    const mac = { on: true }
    const read = client.fakeAgentsMd.read.bind(client.fakeAgentsMd)
    client.fakeAgentsMd.read = async (id) => {
      const { text, ...file } = await read(id)
      return mac.on ? { ...file, sha: null, tooLarge: true } : { ...file, text }
    }
    const write = client.fakeAgentsMd.write.bind(client.fakeAgentsMd)
    client.fakeAgentsMd.write = async (...args) => {
      if (mac.on) throw new TalosClientError('too_large', AGENTS_MD_WORDING.tooLarge)
      return write(...args)
    }
    return mac
  }
  const clickReload = (user: User) => user.click(screen.getByRole('button', { name: INSTRUCTIONS_TEXT.reload }))

  /** Words typed, and a save refused because the file changed on the Mac: the note with Reload is showing. */
  async function refused() {
    const opened = open()
    await opened.user.type(await edit(opened.user), WORDS)
    opened.client.fakeAgentsMd.changeOnMac(opened.thread.id, MACS)
    await clickSave(opened.user)
    await screen.findByRole('alert')
    return opened
  }

  it.each([
    ['too large', true],
    ['changed', false],
  ])('keeps words typed while a reload was loading, when the file turns out %s', async (_name, large) => {
    const { client, user } = await refused()
    await user.clear(box())
    await user.type(box(), '# Old\n') // back to the loaded text: nothing is unsaved when Reload is pressed
    if (large) tooLargeOnMac(client)
    const send = hold(client, 'read')
    await clickReload(user)
    await user.type(box(), WORDS)
    await send()
    expect(box().value).toBe(`# Old\n${WORDS}`)
    expect(screen.getByTestId('instructions-note').textContent).toContain('Your text is kept.')
  })
})
