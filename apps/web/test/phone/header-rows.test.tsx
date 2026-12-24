// @vitest-environment jsdom
// The phone header, one test per row of what the old header carried: where each thing is now.
import type { ThreadT } from '@talos-app/protocol'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useBellStore } from '../../src/features/bell/store.ts'
import { PhoneHeader } from '../../src/features/phone/PhoneHeader.tsx'
import { usePhonePanel } from '../../src/features/phone/phoneStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { card, world } from '../bell/world.tsx'

const view = vi.hoisted(() => ({ kind: 'main', ctx: undefined as { used: number } | undefined }))
vi.mock('../../src/features/session/threadContext.ts', async (o) => ({
  ...(await o<object>()),
  useThreadContext: () => view,
}))
vi.mock('../../src/features/session/SessionTrigger.tsx', async (o) => ({
  ...(await o<object>()),
  useSessionSupported: () => true,
}))

beforeEach(() => {
  localStorage.clear()
  useBellStore.setState({ open: null, ghosts: [], opened: new Set() })
  view.kind = 'main'
  view.ctx = { used: 31 }
})
afterEach(() => {
  cleanup()
  usePhonePanel.getState().set(null)
})

function Where() {
  const l = useLocation()
  return <output data-testid="where">{l.pathname + l.search}</output>
}

type Props = Partial<Parameters<typeof PhoneHeader>[0]>
function draw(props: Props = {}, { cards = 0, unread = 0, quiet = false } = {}) {
  const client = world(Array.from({ length: cards }, () => card()))
  client.store.setState((s) => ({
    ...s,
    unread: (unread ? { trip: unread } : {}) as Record<string, number>,
    ...(quiet ? { statuses: {} } : {}),
  }))
  const thread = client.store.getState().threads.find((t) => t.id === 'general') as ThreadT
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter>
          <PhoneHeader thread={thread} state="idle" {...props} />
          <Where />
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
  return { client, thread }
}
const ring = () => screen.getByTestId('session-trigger')

describe('the phone header', () => {
  it('menu button: stays and opens the menu', async () => {
    draw()
    await userEvent.click(screen.getByTestId('phone-menu-button'))
    expect(usePhonePanel.getState().open).toBe('menu')
  })

  it('magnifying glass: opens the search of this thread', async () => {
    const onSearch = vi.fn()
    draw({ onSearch })
    await userEvent.click(screen.getByRole('button', { name: 'Search this thread' }))
    expect(onSearch).toHaveBeenCalledOnce()
  })

  it('ring with the percent: the number sits inside, the same tap opens the panel', async () => {
    draw()
    expect(screen.getByTestId('context-ring-svg').textContent).toBe('31')
    expect(screen.getByRole('button', { name: /^Your agent, chat 31 percent full/ })).toBe(ring())
    await userEvent.click(ring())
    expect(usePhonePanel.getState().open).toBe('session')
  })

  it('three dots at the far right: the thread settings', async () => {
    const { thread } = draw()
    const dots = screen.getByRole('button', { name: 'Thread settings' })
    expect(screen.getByTestId('phone-header').lastElementChild).toBe(dots)
    await userEvent.click(dots)
    expect(screen.getByTestId('where').textContent).toBe(`/t/${thread.id}/overview?settings=1`)
  })
})
