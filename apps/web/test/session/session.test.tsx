// CC-C3: the session store, sheet panel, header chip and composer `/` picker, against the scripted fake session.

import { agentRowSample, agentsSnapshotSample } from '@talos-app/testkit'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { SessionPanel } from '../../src/features/session/SessionPanel.tsx'
import { createSessionController } from '../../src/features/session/store.ts'
import { ClientProvider, NoAnswerError } from '../../src/lib/client.ts'
import type { FakeClientOptions } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

function mount(opts: FakeClientOptions = {}, ui?: (client: ReturnType<typeof setup>) => React.ReactElement) {
  const client = setup(opts)
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter>{ui ? ui(client) : <SessionPanel threadId="general" />}</MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
  return client
}

const sentControls = (c: ReturnType<typeof setup>) => c.sent.filter((f) => f.type === 'session.control')

describe('controls build the right signed frame', () => {
  describe('Stop background tasks (idle SDK Main with live background tasks)', () => {
    const base = {
      session_id: 'main-session',
      scope: 'main',
      source: 'hooks',
      rate_limits: [],
      surfaces: [],
    } as const
    const idle = (client: ReturnType<typeof setup>, over: Record<string, unknown>) =>
      client.emit('session.state', {
        state: {
          ...base,
          rate_limits: [],
          surfaces: [],
          at: new Date().toISOString(),
          busy: false,
          capabilities: ['compact', 'stop'],
          ...over,
        },
      })

    const shell = (id: string, over: Record<string, unknown> = {}) =>
      agentRowSample({
        id,
        kind: 'shell',
        type: 'shell',
        title: `job ${id}`,
        background: true,
        stoppable: true,
        ...over,
      })
    const rows = (client: ReturnType<typeof setup>, list: ReturnType<typeof agentRowSample>[], over = {}) =>
      client.emit('session.agents', { agents: agentsSnapshotSample(list, { session_id: 'main-session', ...over }) })

    it("is not there with no live background row, a snapshot that cannot stop or is another session's, no stop capability, or a turn running", async () => {
      const client = mount()
      await screen.findByTestId('session-controls')
      const gone = () => expect(screen.queryByRole('button', { name: /Stop background tasks/ })).toBeNull()
      const settled = () => screen.findByRole('button', { name: 'Compact' })
      idle(client, {})
      await settled()
      gone() // no snapshot yet
      rows(client, [
        agentRowSample({ id: 'fg', background: false }),
        shell('x', { status: 'completed', stoppable: false }),
      ])
      await settled()
      gone()
      rows(client, [shell('a')])
      await screen.findByRole('button', { name: /Stop background tasks/ })
      rows(client, [shell('a')], { can_stop: false })
      await settled()
      gone()
      rows(client, [shell('a')], { session_id: 'another-session' })
      await settled()
      gone()
      rows(client, [shell('a')])
      idle(client, { capabilities: ['compact'] })
      await settled()
      gone()
      idle(client, { busy: true, turn_id: 't1', capabilities: ['stop'] })
      await screen.findByRole('button', { name: 'Stop' }) // the turn's own Stop, exactly as before
      gone()
    })
  })
  it('New conversation asks in-app first, then sends clear', async () => {
    const client = mount()
    await userEvent.click(await screen.findByRole('button', { name: 'New conversation' }))
    expect(sentControls(client)).toHaveLength(0)
    await userEvent.click(screen.getByRole('button', { name: 'Start new' }))
    await waitFor(() => expect(sentControls(client)).toHaveLength(1))
    expect(sentControls(client)[0]).toMatchObject({ action: 'clear' })
    expect(sentControls(client)[0]).not.toHaveProperty('args')
  })
})

describe('failures show the result text', () => {
  it('refuses on the phone, before sending, what the policy would refuse', async () => {
    const client = setup()
    const ctl = createSessionController(client)
    ctl.start()
    await Promise.resolve() // ready is delivered in a microtask
    const o = await ctl.stopTurn('general') // not busy: no turn to stop
    expect(o).toMatchObject({ kind: 'error', local: true })
    const o2 = await ctl.command('general', 'model', 'gpt-9')
    expect(o2).toMatchObject({ kind: 'error', local: true, code: 'model_not_allowed' })
    expect(sentControls(client)).toHaveLength(0)
  })
})

vi.setConfig({ testTimeout: 15000 })

it('submits a highlighted compact once while Enter is held', async () => {
  const { fireEvent } = await import('@testing-library/react')
  const client = mount({}, () => <Composer threadId="general" />)
  client.session.mute(true)
  const send = vi.spyOn(client, 'sendOwnerFrame')
  const box = screen.getByLabelText('Message')
  await userEvent.type(box, '/compa')
  await screen.findByText('/compact')
  fireEvent.keyDown(box, { key: 'Enter' })
  fireEvent.keyDown(box, { key: 'Enter', repeat: true })
  await Promise.all(send.mock.results.map((r) => r.value))
  const frames = sentControls(client)
  for (const f of frames)
    client.emit('session.control.result', {
      control_id: f.control_id as string,
      ok: true,
      text: 'Compacted.',
      at: new Date().toISOString(),
    })
  expect(frames.map((f) => f.action)).toEqual(['compact'])
})

// #1541: a late answer to an older control must not overwrite what a newer control of the same row shows.
describe('late results after an acknowledgement timeout (#1541)', () => {
  const result = (client: ReturnType<typeof setup>, id: unknown, ok: boolean, text: string) =>
    client.emit('session.control.result', {
      control_id: id as string,
      ok,
      ...(ok ? {} : { code: 'internal' as const }),
      text,
      at: new Date().toISOString(),
    })
  const frames: Array<{ control_id: string }> = []
  const boot = async (send: (f: never) => Promise<void>) => {
    frames.length = 0
    const client = setup({ agents: 'demo' })
    client.sendOwnerFrame = (async (f: { control_id: string }) => {
      frames.push(f)
      return (send as (f: unknown) => Promise<void>)(f)
    }) as never
    const ctl = createSessionController(client)
    ctl.start()
    await Promise.resolve() // ready is delivered in a microtask
    return { client, ctl }
  }

  it('R1-3: a dropped socket after the send is ambiguous too: a replayed result is applied', async () => {
    const { client, ctl } = await boot(async () => {
      throw new NoAnswerError('internal', 'Connection lost')
    })
    await ctl.compact('general')
    const id = frames[0]!.control_id
    result(client, id, true, 'Compacted.')
    expect(ctl.store.getState().last?.text).toBe('Compacted.')
  })
})
