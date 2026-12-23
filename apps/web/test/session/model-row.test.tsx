// The one place for a chat's model, the first row of the Session panel: it names what is in use, a tap opens the list, a pick
// goes to the session that answers this chat (Main's command, or the chat's own agent settings), and where nothing could be
// changed the row only says it.
import {
  AgentConfig,
  type AgentConfigT,
  type SessionStateT,
  THREAD_SESSIONS_FEATURE,
  type ThreadT,
} from '@talos-app/protocol'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ModelRow } from '../../src/features/session/ModelRow.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const settle = () => act(async () => new Promise<void>((r) => setTimeout(r, 30)))
const sdkMain = (over: Partial<SessionStateT> = {}): SessionStateT => ({
  session_id: 'main-session',
  scope: 'main',
  source: 'hooks',
  busy: false,
  capabilities: ['compact'],
  model: { id: 'opus' },
  effort: 'high',
  rate_limits: [],
  surfaces: [],
  at: new Date().toISOString(),
  ...over,
})
const trip: ThreadT = {
  id: 'trip',
  name: 'Trip',
  kind: 'fixed',
  order: 2,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  session: 'dedicated',
  runtime: 'sdk',
}

async function draw(client: FakeClient, threadId = 'general') {
  render(
    <ClientProvider client={client}>
      <ModelRow threadId={threadId} />
    </ClientProvider>,
  )
  await settle()
}
async function onSdkMain(over: Partial<SessionStateT> = {}, threadId = 'general') {
  const client = setup({ mod: 'absent' })
  await draw(client, threadId)
  await act(async () => client.emit('session.state', { state: sdkMain(over) }))
  return client
}
/** A chat with its own agent, set to `opts`, on a Mac that can host it. */
async function onOwnAgent(opts: ThreadT['session_opts'], supported = true, running: unknown[] = []) {
  const client = setup({ mod: 'absent' })
  const cur = client.store.getState().config as AgentConfigT
  const next = AgentConfig.parse({
    ...cur,
    threads: [...cur.threads, { ...trip, ...(opts ? { session_opts: opts } : {}) }],
    dedicated: { enabled: true },
  })
  const presence = client.store.getState().presence
  client.store.setState({
    config: next,
    threads: next.threads,
    presence: { ...presence, features: [...(presence.features ?? []), THREAD_SESSIONS_FEATURE] },
  })
  await draw(client, 'trip')
  await act(async () =>
    client.emit('workers.status', {
      status: {
        supported,
        supervisor_online: supported,
        max_live: 3,
        live: 0,
        governor: { state: 'ok' },
        threads: running as never,
        at: new Date().toISOString(),
      },
    } as never),
  )
  return client
}
const row = () => screen.getByTestId('session-model')
const chip = () => screen.getByRole('button', { name: /^Model/ })
const controls = (c: FakeClient) => c.sent.filter((f) => f.type === 'session.control')
const optsOf = (c: FakeClient, id: string) => c.store.getState().config?.threads.find((t) => t.id === id)?.session_opts

describe('the model row on Main', () => {
  it('one tap opens both lists with the current ones checked, and a pick sends that one command', async () => {
    const client = await onSdkMain()
    await userEvent.click(chip())
    const models = await screen.findByRole('radiogroup', { name: /^Model/ })
    expect(within(models).getByRole('radio', { name: 'Opus' }).getAttribute('aria-checked')).toBe('true')
    const efforts = screen.getByRole('radiogroup', { name: 'How long it thinks' })
    expect(within(efforts).getByRole('radio', { name: 'Long' }).getAttribute('aria-checked')).toBe('true')
    await userEvent.click(within(models).getByRole('radio', { name: 'Sonnet' }))
    await waitFor(() => expect(controls(client)).toHaveLength(1))
    expect(controls(client)[0]).toMatchObject({
      thread_id: 'general',
      action: 'type_command',
      command: 'model',
      args: 'sonnet',
    })
  })

  it('an effort pick sends the level Claude Code knows', async () => {
    const client = await onSdkMain()
    await userEvent.click(chip())
    await userEvent.click(await screen.findByRole('radio', { name: 'Longer' }))
    await waitFor(() => expect(controls(client)).toHaveLength(1))
    expect(controls(client)[0]).toMatchObject({ command: 'effort', args: 'xhigh' })
  })

  it('a tap on exactly what is in use sends nothing; an effort only assumed to be automatic is sent', async () => {
    const client = await onSdkMain()
    await userEvent.click(chip())
    await userEvent.click(await screen.findByRole('radio', { name: 'Opus' }))
    await userEvent.click(screen.getByRole('radio', { name: 'Long' }))
    await settle()
    expect(controls(client)).toHaveLength(0)
    await act(async () => client.emit('session.state', { state: sdkMain({ effort: undefined }) }))
    await userEvent.click(screen.getByRole('radio', { name: 'Automatic (usual for this model)' }))
    await waitFor(() => expect(controls(client)).toHaveLength(1))
    expect(controls(client)[0]).toMatchObject({ command: 'effort', args: 'auto' })
  })
})

describe('the model row in a chat with its own agent', () => {
  it('shows that agent’s settings, never Main’s, and saves a pick for this chat only', async () => {
    const client = await onOwnAgent({ model: 'sonnet', effort: 'low', idle_park_min: 45 } as ThreadT['session_opts'])
    await act(async () => client.emit('session.state', { state: sdkMain() }))
    expect(chip().textContent).toBe('Model: Sonnet')
    const others = JSON.stringify(client.store.getState().config?.threads.filter((t) => t.id !== 'trip'))
    await userEvent.click(chip())
    await userEvent.click(await screen.findByRole('radio', { name: 'Haiku' }))
    await waitFor(() => expect(optsOf(client, 'trip')?.model).toBe('haiku'))
    expect(optsOf(client, 'trip')).toMatchObject({ effort: 'low', idle_park_min: 45 })
    await userEvent.click(screen.getByRole('radio', { name: 'Longest' }))
    await waitFor(() => expect(optsOf(client, 'trip')?.effort).toBe('max'))
    expect(JSON.stringify(client.store.getState().config?.threads.filter((t) => t.id !== 'trip'))).toBe(others)
    expect(controls(client)).toHaveLength(0)
  })

  it('falls back to Main’s model when the Mac is not running the chat’s own agent', async () => {
    const client = await onOwnAgent(undefined, false)
    await act(async () => client.emit('session.state', { state: sdkMain() }))
    expect(row().textContent).toContain('Model: Opus')
  })
})
