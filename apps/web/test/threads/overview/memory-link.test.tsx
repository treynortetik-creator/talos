// #1628: the Memory link in a thread's settings opens the agent's own memory folder in Thread files, with Nyx beside it as an
// extra. It opened the Nyx screen, which with no Nyx connected shows only an address to fill in.
import { AgentConfig, type AgentConfigT, type ThreadT } from '@talos-app/protocol'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { ThreadFilesScreen } from '../../../src/features/files/ThreadFiles.tsx'
import { MemoryTab } from '../../../src/features/threads/overview/OtherTabs.tsx'
import { ClientProvider } from '../../../src/lib/client.ts'
import type { FakeClient } from '../../../src/lib/fakeClient.ts'
import { LocationProbe, setup } from '../../cards/helpers.tsx'

afterEach(cleanup)

const NOTE = 'memory/2026-12-16.md'
const trip: ThreadT = {
  id: 'trip',
  name: 'Trip',
  kind: 'agent',
  order: 2,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
}

function seed(files: Record<string, string>, extra: Record<string, unknown> = {}, own: Partial<ThreadT> = {}) {
  const c = setup({ files: { root: '/Users/alex/talos-agent', files } })
  const cur = c.store.getState().config as AgentConfigT
  const next = AgentConfig.parse({ ...cur, threads: [...cur.threads, { ...trip, ...own }], ...extra })
  c.store.setState((s) => ({
    ...s,
    config: next,
    threads: next.threads,
    presence: { ...s.presence, bridge_online: true },
  }))
  return c
}

const WITH_MEMORY = { 'README.md': '# Agent', [NOTE]: 'The mascot is a hedgehog named bramble.' }

function open(c: FakeClient, id: string) {
  const thread = c.store.getState().threads.find((t) => t.id === id) as ThreadT
  render(
    <ClientProvider client={c}>
      <MemoryRouter initialEntries={['/tab']}>
        <Routes>
          <Route path="/tab" element={<MemoryTab thread={thread} />} />
          <Route path="/files" element={<ThreadFilesScreen />} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>
    </ClientProvider>,
  )
}
const memoryLink = () => screen.getByRole('link', { name: 'Memory' })

describe('the Memory link in thread settings', () => {
  it("with no Nyx connected, lands on the agent's memory files, and a saved note opens from there", async () => {
    const c = seed(WITH_MEMORY)
    open(c, 'general')
    await userEvent.click(memoryLink())
    expect((await screen.findByRole('treeitem', { name: 'memory' })).getAttribute('aria-expanded')).toBe('true')
    await userEvent.click(await screen.findByRole('treeitem', { name: '2026-12-16.md' }))
    expect(await screen.findByText(/hedgehog named bramble/)).toBeTruthy()
    expect(c.fakeFiles.calls.every((x) => x.threadId === 'general')).toBe(true)
  })
})
