// A new build is out and the page comes back to the front. What the owner has put in a draft and this page alone holds (a
// terminal quote, a card answer, a card edit, Settings > Agent edits, a thread's Overview edits, a scheduled job not saved yet)
// holds the automatic reload; the Reload button stays.
import { AGENTS_MD_FEATURE, AgentConfig, Thread } from '@talos-app/protocol'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAgentDraft, setAgentDraft } from '../../src/features/agent-config/draftStore.ts'
import { draftFromConfig } from '../../src/features/agent-config/patch.ts'
import { resetAnswerDrafts, updateAnswerDraft } from '../../src/features/cards/answerDrafts.ts'
import { resetEditDrafts, saveEditDraft } from '../../src/features/cards/editDrafts.ts'
import { renderedHash } from '../../src/features/cards/logic.ts'
import { resetComposer, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { UpdateReady, VISIBLE_RELOAD_DELAY_MS } from '../../src/features/pwa/UpdateReady.tsx'
import { ScheduleForm } from '../../src/features/schedules/ScheduleForm.tsx'
import { QuoteInChat } from '../../src/features/terminal/remote/QuoteInChat.tsx'
import { INSTRUCTIONS_TEXT } from '../../src/features/thread-sessions/Instructions.tsx'
import { ThreadOverviewPage } from '../../src/features/threads/overview/ThreadOverview.tsx'
import { noteServerVersion, resetAppUpdate } from '../../src/lib/appUpdate.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { resetReloadHolds } from '../../src/lib/reloadHold.ts'
import { SlowPatch } from '../../src/lib/socketSchedules.ts'
import { makeCard, setup } from '../cards/helpers.tsx'

const reset = () => {
  resetAppUpdate()
  resetReloadHolds()
  resetComposer()
  resetAnswerDrafts()
  resetEditDrafts()
  resetAgentDraft()
  sessionStorage.clear()
}
beforeEach(() => {
  reset()
  Object.defineProperty(navigator, 'serviceWorker', {
    value: { controller: null, addEventListener() {}, removeEventListener() {} },
    configurable: true,
  })
  vi.useFakeTimers({ shouldAdvanceTime: true })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  reset()
})

const show = (client = setup(), page: ReactNode = null) => {
  const reload = vi.fn()
  render(
    <ClientProvider client={client}>
      <MetaProvider store={createMetaStore()}>
        <MemoryRouter initialEntries={['/terminal']}>
          <QuoteInChat target="general" name="General" shell={false} text={'error: build failed\nline 2'} />
          {page}
          <UpdateReady reload={reload} running="a446f3e" />
        </MemoryRouter>
      </MetaProvider>
    </ClientProvider>,
  )
  return reload
}
const typist = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
const comeBack = () =>
  act(async () => {
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(VISIBLE_RELOAD_DELAY_MS + 200)
  })
const updateAndComeBack = async () => {
  act(() => noteServerVersion('b81c0de', 'a446f3e'))
  await comeBack()
}

describe('a terminal quote waiting in a draft', () => {
  it('control: with nothing held the page does reload by itself', async () => {
    const reload = show()
    await updateAndComeBack()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('holds the automatic reload, keeps the Reload button, and lets go once the quote is removed', async () => {
    const reload = show()
    const user = typist()
    await user.click(screen.getByTestId('terminal-quote-in-chat'))
    expect(screen.getByText(/Added to the draft/)).toBeTruthy()
    expect(useComposerStore.getState().quotes.general).toHaveLength(1)
    await updateAndComeBack()
    expect(reload).not.toHaveBeenCalled()
    expect(screen.getByTestId('update-reload')).toBeTruthy()
    act(() => useComposerStore.getState().clearQuotes('general')) // sent or removed
    await comeBack()
    expect(reload).toHaveBeenCalledTimes(1)
  })
})

describe('an unsent card answer or edit whose card is not on screen', () => {
  const withCard = (over: Record<string, unknown> = {}) => {
    const card = makeCard(over)
    const client = setup()
    client.store.setState({ cards: [card] })
    return { card, client }
  }
  const settle = (client: ReturnType<typeof setup>) =>
    act(() => client.store.setState((s) => ({ cards: s.cards.map((c) => ({ ...c, state: 'resolved' as const })) })))

  it('typed words hold the reload until the card is settled', async () => {
    const { card, client } = withCard()
    updateAnswerDraft(card.id, renderedHash(card), () => ({ open: true, text: 'Make it shorter' }))
    const reload = show(client)
    await updateAndComeBack()
    expect(reload).not.toHaveBeenCalled()
    settle(client) // answered on another device: these words have nowhere to go any more
    await comeBack()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('a picked option, or words typed for one question, hold it', async () => {
    const { card, client } = withCard()
    const reload = show(client)
    updateAnswerDraft(card.id, renderedHash(card), () => ({ picked: { 0: 0 } }))
    await updateAndComeBack()
    expect(reload).not.toHaveBeenCalled()
    updateAnswerDraft(card.id, renderedHash(card), () => ({ picked: {}, texts: { 1: 'Medium' } }))
    await comeBack()
    expect(reload).not.toHaveBeenCalled()
  })

  it('a changed card edit holds it until the card is settled', async () => {
    const { card, client } = withCard()
    saveEditDraft(card.id, { fields: { subject: 'Re: Sunday booking' }, body: undefined })
    const reload = show(client)
    await updateAndComeBack()
    expect(reload).not.toHaveBeenCalled()
    settle(client)
    await comeBack()
    expect(reload).toHaveBeenCalledTimes(1)
  })
})

describe('Settings > Agent edits kept after leaving Settings', () => {
  const agentDraft = (change: Partial<ReturnType<typeof draftFromConfig>>) => {
    const client = setup()
    const config = client.store.getState().config
    if (!config) throw new Error('the fake client has a config')
    setAgentDraft({ ...draftFromConfig(config), ...change }, config)
    return client
  }

  it('unsaved edits hold the reload until they are discarded', async () => {
    const reload = show(agentDraft({ agentName: 'Atlas' }))
    await updateAndComeBack()
    expect(reload).not.toHaveBeenCalled()
    act(() => resetAgentDraft())
    await comeBack()
    expect(reload).toHaveBeenCalledTimes(1)
  })
})

describe("a thread's Overview edits while another of its tabs is open", () => {
  type User = ReturnType<typeof typist>
  const go = (user: User, name: string) => user.click(screen.getByRole('tab', { name }))
  const box = () => screen.getByRole('textbox', { name: 'Instructions' })
  const openFile = async (user: User) => {
    await user.click(screen.getByRole('button', { name: INSTRUCTIONS_TEXT.edit }))
    await screen.findByRole('textbox', { name: 'Instructions' })
  }
  /** The page on `tab`, with a file on the Mac written with CRLF: opening it is not an edit. */
  const overview = (tab = 'instructions') => {
    const thread = Thread.parse({
      id: 'work',
      name: 'Work',
      kind: 'fixed',
      order: 2,
      notify: 'all',
      archived: false,
      created_at: '2026-10-28T00:00:00.000Z',
      topic: 'Old topic',
      session: 'dedicated',
      session_opts: { cwd: '/home/alex/work' },
    })
    const client = setup({ agentsMd: { files: { [thread.id]: '# Old\r\nrules\r\n' } } })
    client.store.setState((s) => ({
      config: AgentConfig.parse({
        ...s.config,
        dedicated: { enabled: true },
        threads: [...(s.config?.threads ?? []), thread],
      }),
      threads: [...s.threads, thread],
      presence: { ...s.presence, features: [...(s.presence.features ?? []), AGENTS_MD_FEATURE] },
    }))
    return { client, reload: show(client, <ThreadOverviewPage thread={thread} tab={tab} />), user: typist() }
  }

  it('control: a file opened and a tab looked at, with nothing typed, do not hold it', async () => {
    const { reload, user } = overview()
    await openFile(user)
    await go(user, 'Settings')
    await go(user, 'Tools')
    await updateAndComeBack()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['typed', (user: User) => user.type(box(), 'Be brief')],
    ['all deleted', (user: User) => user.clear(box())],
  ])('AGENTS.md words %s hold it until they are saved', async (_what, change) => {
    const { client, reload, user } = overview()
    await openFile(user)
    await change(user)
    await go(user, 'Tools')
    await updateAndComeBack()
    expect(reload).not.toHaveBeenCalled()
    await go(user, 'Instructions')
    await user.click(screen.getByRole('button', { name: INSTRUCTIONS_TEXT.save }))
    await screen.findByText(INSTRUCTIONS_TEXT.saved)
    expect(client.fakeAgentsMd.onMac('work')).not.toBe('# Old\r\nrules\r\n')
    await go(user, 'Tools')
    await comeBack()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('AGENTS.md words let go when the owner closes the editor', async () => {
    const { reload, user } = overview()
    await openFile(user)
    await user.type(box(), 'Be brief')
    await user.click(screen.getByRole('button', { name: INSTRUCTIONS_TEXT.close }))
    await go(user, 'Tools')
    await updateAndComeBack()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  const topic = () => screen.getByRole('textbox', { name: 'What goes here' })
  it.each([
    ['a typed topic', 'instructions', (user: User) => user.type(topic(), ' and more')],
    ['an emptied topic', 'instructions', (user: User) => user.clear(topic())],
    ['a typed name', 'settings', (user: User) => user.type(screen.getByRole('textbox', { name: 'Name' }), ' desk')],
    ['a picked color', 'settings', (user: User) => user.click(screen.getByRole('button', { name: 'Mint color' }))],
  ])('%s holds it until it is saved', async (_what, tab, change) => {
    const { reload, user } = overview(tab)
    await change(user)
    expect(screen.getAllByTestId('unsaved')).toHaveLength(1)
    await go(user, 'Tools')
    await updateAndComeBack()
    expect(reload).not.toHaveBeenCalled()
    await go(user, tab === 'settings' ? 'Settings' : 'Instructions')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByTestId('unsaved')).toBeNull())
    await go(user, 'Tools')
    await comeBack()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('lets go when the owner leaves the page: its edits are gone then', async () => {
    const { reload, user } = overview()
    await user.type(topic(), ' and more')
    await go(user, 'Tools')
    cleanup()
    const next = show()
    await updateAndComeBack()
    expect(reload).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledTimes(1)
  })
})

describe('a scheduled job whose Save has not gone through, behind the review screen', () => {
  const save = async (answer: 'slow' | 'card' | 'saved') => {
    const client = setup()
    client.schedules.setSavesInForm(answer === 'saved')
    if (answer === 'slow')
      vi.spyOn(client.schedules, 'proposeScheduleChange').mockRejectedValue(new SlowPatch('01JAAAAAAAAAAAAAAAAAAAAAA2'))
    const reload = show(client, <ScheduleForm mode="create" />)
    const user = typist()
    await user.type(screen.getByLabelText('Name'), 'Weekly digest')
    await user.type(screen.getByLabelText('What to do'), 'Summarise the week.')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByRole('button', { name: 'Back to the form' })
    return { client, reload, user }
  }
  const setCard = (client: ReturnType<typeof setup>, state: 'failed' | 'done') =>
    act(() => client.store.setState((s) => ({ cards: s.cards.map((c) => ({ ...c, state })) })))

  it('a Save the Mac never answered holds it, and the words are still there', async () => {
    const { reload, user } = await save('slow')
    await updateAndComeBack()
    expect(reload).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Back to the form' }))
    expect((screen.getByLabelText('What to do') as HTMLTextAreaElement).value).toBe('Summarise the week.')
  })

  it("an older Mac's card holds it while it waits and when it failed, not once it is approved", async () => {
    const { client, reload } = await save('card')
    await waitFor(() => expect(client.store.getState().cards.at(-1)?.state).toBe('pending'))
    await updateAndComeBack()
    expect(reload).not.toHaveBeenCalled()
    setCard(client, 'failed')
    await comeBack()
    expect(reload).not.toHaveBeenCalled()
    setCard(client, 'done')
    await comeBack()
    expect(reload).toHaveBeenCalledTimes(1)
  })
})
