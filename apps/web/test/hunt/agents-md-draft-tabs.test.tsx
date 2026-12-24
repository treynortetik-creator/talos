// Unsaved AGENTS.md words in a thread's Instructions tab, when the owner looks at another tab and comes back.
import { AGENTS_MD_FEATURE, AGENTS_MD_WORDING, AgentConfig, Thread } from '@talos-app/protocol'
import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it } from 'vitest'
import { INSTRUCTIONS_TEXT } from '../../src/features/thread-sessions/Instructions.tsx'
import { ThreadOverviewPage } from '../../src/features/threads/overview/ThreadOverview.tsx'
import { TalosClientError } from '../../src/lib/client.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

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

it.each(['Overview', 'Tools', 'Schedules', 'Memory', 'Activity', 'Settings'])(
  'keeps unsaved AGENTS.md words through a look at the %s tab, and can still save them',
  async (other) => {
    const { client, thread, user } = open()
    await user.type(await edit(user), WORDS)
    await go(user, other)
    expect(screen.queryByRole('textbox', { name: 'Instructions' })).toBeNull()
    await go(user, 'Instructions')
    expect(box().value).toBe(`# Old\n${WORDS}`)
    await user.click(screen.getByRole('button', { name: INSTRUCTIONS_TEXT.save }))
    expect(await screen.findByText(INSTRUCTIONS_TEXT.saved)).toBeTruthy()
    expect(client.fakeAgentsMd.onMac(thread.id)).toBe(`# Old\n${WORDS}`)
  },
)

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

it('says a save went through when the owner left the tab while it was being sent, and loads fresh after it', async () => {
  const { client, thread, user } = open()
  await user.type(await edit(user), WORDS)
  const send = hold(client, 'write')
  await clickSave(user)
  await go(user, 'Tools')
  await send()
  await waitFor(() => expect(client.fakeAgentsMd.onMac(thread.id)).toBe(`# Old\n${WORDS}`))
  client.fakeAgentsMd.changeOnMac(thread.id, MACS)
  await go(user, 'Instructions')
  expect(await screen.findByText(INSTRUCTIONS_TEXT.saved)).toBeTruthy()
  expect(screen.queryByRole('textbox', { name: 'Instructions' })).toBeNull()
  expect((await edit(user)).value).toBe(MACS)
})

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

it('keeps the words and the refusal when a save is refused while another tab is open', async () => {
  const { client, thread, user } = open()
  await user.type(await edit(user), WORDS)
  client.fakeAgentsMd.changeOnMac(thread.id, MACS)
  const send = hold(client, 'write')
  await clickSave(user)
  await go(user, 'Tools')
  await send()
  await go(user, 'Instructions')
  expect(screen.getByRole('alert').textContent).toContain(AGENTS_MD_WORDING.conflict)
  expect(box().value).toBe(`# Old\n${WORDS}`)
  expect(client.fakeAgentsMd.onMac(thread.id)).toBe(MACS)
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
  ['with another tab open', true, false],
  ['with the editor on screen', false, false],
  ['and still refuses to save over the changed file', false, true],
])('keeps the words and says so when a reload finds the file too large, %s', async (_name, away, saveFirst) => {
  const { client, thread, user } = await refused()
  const mac = tooLargeOnMac(client)
  const send = hold(client, 'read')
  await clickReload(user)
  if (away) await go(user, 'Tools')
  await send()
  if (away) await go(user, 'Instructions')
  expect(box().value).toBe(`# Old\n${WORDS}`)
  expect(screen.getByRole('alert').textContent).toContain('Your text is kept.')
  expect(screen.getByRole('alert').textContent).toContain(AGENTS_MD_WORDING.tooLarge)
  // once the file is smaller, a save is still checked against the revision the words were typed over
  mac.on = false
  if (saveFirst) {
    await clickSave(user)
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(AGENTS_MD_WORDING.conflict))
    expect(client.fakeAgentsMd.onMac(thread.id)).toBe(MACS)
  }
  // and Reload shows the Mac's text beside the words, which can then be saved
  await clickReload(user)
  expect((await screen.findByTestId('instructions-mac-text')).textContent).toBe(MACS)
  await clickSave(user)
  expect(await screen.findByText(INSTRUCTIONS_TEXT.saved)).toBeTruthy()
  expect(client.fakeAgentsMd.onMac(thread.id)).toBe(`# Old\n${WORDS}`)
})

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
