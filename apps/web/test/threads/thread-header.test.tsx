import { fireEvent, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { PANES_QUERY, PaneColumn } from '../../src/features/panes/Panes.tsx'
import { closePane } from '../../src/features/panes/panesStore.ts'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

vi.mock('../../src/lib/native/shell.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/native/shell.ts')>()),
  getShell: () => ({ kind: 'desktop' }),
}))

afterEach(() => {
  closePane('general', 'terminal')
  vi.unstubAllGlobals()
})

it.each(['idle', 'queued'] as const)('reserves the %s pill beside a long title with Terminal open', (state) => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === PANES_QUERY,
    addEventListener() {},
    removeEventListener() {},
  }))
  const name = 'W'.repeat(120)
  const client = setup()
  client.store.setState((s) => ({
    threads: s.threads.map((t) => (t.id === 'general' ? { ...t, name } : t)),
    statuses: { general: { thread_id: 'general', state, since: new Date().toISOString() } },
  }))
  renderWith(
    <>
      <ThreadScreen />
      <PaneColumn threadId="general" />
    </>,
    client,
    '/t/general',
    '/t/:thread',
  )
  const header = within(screen.getByRole('banner'))
  fireEvent.click(header.getByRole('button', { name: 'Terminal' }))
  expect(screen.getByRole('region', { name: 'Terminal' })).toBeTruthy()
  expect(header.getByRole('button', { name: 'Library' })).toBeTruthy()

  // jsdom has no layout. The title and pill must share a flex row without a shrinking box around the pill.
  const title = header.getByRole('heading', { name })
  const pill = header.getByTestId('status-word')
  expect(pill.textContent?.toLowerCase()).toBe(state)
  expect(title.classList).toContain('truncate')
  expect(pill.classList).toContain('shrink-0')
  expect(pill.parentElement?.classList).toContain('contents')
  expect(pill.parentElement?.parentElement).toBe(title.parentElement)
  expect(title.parentElement?.classList).toContain('flex-wrap')
  expect(title.classList).toContain('flex-1')
})
