// Thread settings → Under (sub-threads): which threads it offers, that it writes parent_id through the normal config.patch
// (null to take a thread out), and that the Mac's refusal shows in its own words with the choice back on what is saved.
import { AgentConfig, type AgentConfigT, SUBTHREADS_FEATURE, type ThreadT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { underChoices } from '../../src/features/threads/manage/UnderPicker.tsx'
import { ThreadOverviewPage } from '../../src/features/threads/overview/ThreadOverview.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

const T = (id: string, name: string, over: Partial<ThreadT> = {}): ThreadT => ({
  id,
  name,
  kind: 'agent',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...over,
})
const EXTRA = [
  T('work', 'Work'),
  T('daily', 'Daily'),
  T('trip', 'Trip'),
  T('visas', 'Visas', { parent_id: 'trip' }),
  T('old', 'Old', { archived: true }),
]

function client(features: string[] = [SUBTHREADS_FEATURE]): FakeClient {
  const c = setup()
  const cur = c.store.getState().config as AgentConfigT
  const next = AgentConfig.parse({ ...cur, threads: [...cur.threads, ...EXTRA] })
  const presence = c.store.getState().presence
  c.store.setState({
    config: next,
    threads: next.threads,
    presence: { ...presence, bridge_online: true, features: [...(presence.features ?? []), ...features] },
  })
  return c
}
const thread = (c: FakeClient, id: string) => c.store.getState().threads.find((t) => t.id === id) as ThreadT

function open(c: FakeClient, id: string) {
  return render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={c}>
        <MemoryRouter>
          <ThreadOverviewPage thread={thread(c, id)} tab="settings" />
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
}
const select = () => within(screen.getByTestId('thread-under')).getByRole('combobox') as HTMLSelectElement
const offered = () => [...select().options].filter((o) => !o.disabled).map((o) => o.value)

describe('Under: what it offers', () => {
  it('none, or a top-level thread that is not archived, not the inbox and not itself', () => {
    const c = client()
    expect(underChoices(c.store.getState().threads, thread(c, 'daily')).map((t) => t.id)).toEqual(
      expect.arrayContaining(['general', 'work', 'trip']),
    )
    open(c, 'daily')
    const ids = offered()
    expect(ids[0]).toBe('') // No thread (top level)
    expect(ids).toEqual(expect.arrayContaining(['work', 'trip', 'general']))
    for (const never of ['daily', 'visas', 'old', 'inbox']) expect(ids).not.toContain(never)
  })
})

describe('Under: what it writes', () => {
  it('picking Work writes parent_id through config.patch', async () => {
    const c = client()
    open(c, 'daily')
    await act(async () => fireEvent.change(select(), { target: { value: 'work' } }))
    await waitFor(() => expect(thread(c, 'daily').parent_id).toBe('work'))
    expect(select().value).toBe('work')
  })

  it('"No thread" takes a sub-thread out: the patch says null, so the Mac does not keep the old parent', async () => {
    const c = client()
    const sent: Array<Record<string, unknown>> = []
    const real = c.patchConfig.bind(c)
    c.patchConfig = (patch) => {
      sent.push(patch)
      return real(patch)
    }
    open(c, 'visas')
    expect(select().value).toBe('trip')
    await act(async () => fireEvent.change(select(), { target: { value: '' } }))
    await waitFor(() => expect(thread(c, 'visas').parent_id).toBeUndefined())
    expect(sent).toHaveLength(1)
    const wire = ((sent[0]?.threads ?? []) as Array<Record<string, unknown>>).find((t) => t.id === 'visas')
    expect(wire).toHaveProperty('parent_id', null)
  })

  it("the Mac's refusal shows in its own words, and the choice goes back to what is saved", async () => {
    const c = client()
    const reason = 'thread "daily": a sub-thread\'s folder must be inside its parent\'s folder'
    c.failNextPatchWith('bad_frame', reason)
    const said = "A sub-thread's folder must be inside its parent's folder" // without the thread's id
    open(c, 'daily')
    await act(async () => fireEvent.change(select(), { target: { value: 'work' } }))
    await waitFor(() =>
      expect(screen.getAllByRole('alert').map((a) => a.textContent)).toContainEqual(expect.stringContaining(said)),
    )
    expect(screen.getAllByRole('alert').filter((a) => a.textContent?.includes(said))).toHaveLength(1) // shown once
    expect(thread(c, 'daily').parent_id).toBeUndefined()
    expect(select().value).toBe('')
  })
})
