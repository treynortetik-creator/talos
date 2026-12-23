// @vitest-environment jsdom
import {
  AgentConfig,
  type AgentConfigT,
  SESSION_TYPE_COMMAND_FEATURE,
  type SessionInventoryT,
  THREAD_SESSIONS_FEATURE,
  type ThreadT,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { Palette } from '../../src/features/palette/Palette.tsx'
import { usePalette } from '../../src/features/palette/store.ts'
import { getSessionController } from '../../src/features/session/store.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => {
  fireEvent.keyUp(window, { key: 'Enter' })
  act(() => usePalette.getState().close())
  cleanup()
})
const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms))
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
const row = (name: string, source: 'builtin' | 'user', route: 'control' | 'message') => ({
  name,
  description: name,
  source,
  route,
})
const listOf = (...rows: ReturnType<typeof row>[]): SessionInventoryT => ({
  commands: rows,
  models: [],
  efforts: [],
  mcp_servers: [],
  plugins: [],
  at: new Date().toISOString(),
})
const THREAD_LIST = listOf(row('compact', 'builtin', 'control'), row('trip-skill', 'user', 'message'))
const MAIN_LIST = listOf(row('compact', 'builtin', 'control'), row('main-skill', 'user', 'message'))

async function mount(list: SessionInventoryT | null = THREAD_LIST) {
  const client = setup({ mod: 'absent' })
  const cur = client.store.getState().config as AgentConfigT
  const next = AgentConfig.parse({ ...cur, threads: [...cur.threads, trip], dedicated: { enabled: true } })
  const presence = client.store.getState().presence
  client.store.setState({
    config: next,
    threads: next.threads,
    presence: {
      ...presence,
      features: [...(presence.features ?? []), THREAD_SESSIONS_FEATURE, SESSION_TYPE_COMMAND_FEATURE],
    },
  })
  getSessionController(client).start()
  renderWith(<Palette mac />, client, '/t/trip', '/t/:thread')
  await act(async () => wait())
  await act(async () => client.emit('session.inventory', { inventory: MAIN_LIST }))
  if (list) await act(async () => client.emit('session.thread_inventory', { thread_id: 'trip', inventory: list }))
  await act(async () => usePalette.getState().open('palette'))
  return client
}

it('Cmd+K in a thread with its own SDK session lists that session’s skill (as the composer picker does)', async () => {
  await mount()
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '/trip' } })
  expect(screen.queryByRole('option', { name: /\/trip-skill/ })).not.toBeNull() // fails: not listed
})

it('Cmd+K in that thread does not offer Main’s skill, which the thread cannot run', async () => {
  await mount()
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '/main' } })
  expect(screen.queryByRole('option', { name: /\/main-skill/ })).toBeNull() // fails: listed, "Sends as message"
})
