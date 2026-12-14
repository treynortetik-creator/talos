// #937: when the browser denies clipboard reading, "Paste setup link" must say the clipboard could not be read and point at the
// entry field, not call the (unseen) link invalid. A readable clipboard with junk still gets "doesn't look like a setup link".
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EnrollPage } from '../../src/features/auth/EnrollPage.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { getPlatform, setPlatform } from '../../src/lib/platform.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'

const web = getPlatform()

function open(read: () => Promise<string | null>) {
  history.replaceState(null, '', '/enroll')
  setPlatform({ ...web, clipboard: { ...web.clipboard, read } })
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={createFakeClient() as never}>
        <MemoryRouter>
          <EnrollPage />
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
}

beforeEach(() => localStorage.clear())
afterEach(() => {
  cleanup()
  setPlatform(web)
})

describe('Paste setup link with clipboard access (#937)', () => {
  it('blocked clipboard: explains the browser could not read it and to paste in the field', async () => {
    open(async () => null)
    fireEvent.click(screen.getByRole('button', { name: 'Paste setup link' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toMatch(/clipboard|permission|manually|type the link/i)
    expect(alert.textContent).not.toMatch(/doesn't look like/)
  })

  it('readable but wrong text still says it is not a setup link', async () => {
    open(async () => 'hello')
    fireEvent.click(screen.getByRole('button', { name: 'Paste setup link' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/doesn't look like a setup link/))
  })
})
