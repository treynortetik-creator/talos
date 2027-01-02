// Shared setup of the Session panel and thread-session tests.
import { AgentConfig, type AgentConfigT, THREAD_SESSIONS_FEATURE, type ThreadT } from '@talos-app/protocol'
import { render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'

/** `el` inside the providers a screen needs; `show` draws another in the same page. */
export function renderApp(client: FakeClient, el: ReactNode) {
  const tree = (node: ReactNode) => (
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter>{node}</MemoryRouter>
      </ClientProvider>
    </StorageProvider>
  )
  const view = render(tree(el))
  return { ...view, show: (node: ReactNode) => view.rerender(tree(node)) }
}

/** Adds `threads` on a Mac that hosts own sessions, with the switch for them on. */
export function withOwnSessions(client: FakeClient, ...threads: ThreadT[]) {
  const cur = client.store.getState().config as AgentConfigT
  const next = AgentConfig.parse({ ...cur, threads: [...cur.threads, ...threads], dedicated: { enabled: true } })
  const presence = client.store.getState().presence
  client.store.setState({
    config: next,
    threads: next.threads,
    presence: { ...presence, features: [...(presence.features ?? []), THREAD_SESSIONS_FEATURE] },
  })
}
