// #1787: a thread without its own agent says where Main's tools are listed, and the link goes there.
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { ToolsTab } from '../../src/features/threads/overview/OtherTabs.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

describe('the Tools tab of a thread that uses the main session', () => {
  it("points at the list of Main's tools, not at the webhook list", () => {
    const client = setup()
    const thread = client.store.getState().threads[0]
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter>
            <ToolsTab thread={thread} />
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
    const link = screen.getByRole('link') as HTMLAnchorElement
    expect(link.getAttribute('href')).toBe('/settings/advanced?section=session')
    expect(document.body.textContent).not.toMatch(/Integrations/)
  })
})
