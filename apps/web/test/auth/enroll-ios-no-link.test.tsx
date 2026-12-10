// #851: an iPhone browser that opens setup from the sign-in screen has no setup link yet. The "Add Talos to your Home Screen first"
// card must not tell the owner to tap a Copy button that is not there; it says where the link comes from instead. With a link, the
// Copy step and its button stay as they were.
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EnrollPage } from '../../src/features/auth/EnrollPage.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { getPlatform, setPlatform } from '../../src/lib/platform.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'

const web = getPlatform()

function page(hash: string): string {
  history.replaceState(null, '', `/enroll${hash}`)
  const client = createFakeClient()
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client as never}>
        <MemoryRouter>
          <EnrollPage />
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
  return document.body.textContent ?? ''
}

beforeEach(() => {
  localStorage.clear()
  setPlatform({ ...web, isIos: () => true, installState: () => 'browser' as never })
})
afterEach(() => {
  cleanup()
  setPlatform(web)
  localStorage.clear()
})

describe('iPhone Home Screen card (#851)', () => {
  it('with no setup link: no Copy step and no missing button; it says to get the link from the computer', () => {
    const t = page('')
    expect(t).toContain('to your Home Screen first')
    expect(t).not.toContain('Copy setup link')
    expect(screen.queryByRole('button', { name: /copy setup link/i })).toBeNull()
    expect(t).toMatch(/Paste setup link/)
    expect(t).toMatch(/computer/i)
  })

  it('with a setup link: the Copy step and its button are both there', () => {
    const t = page('#0123456789ABCDEFGHJKMNPQRS')
    expect(t).toContain('Copy setup link below')
    expect(screen.getByRole('button', { name: 'Copy setup link' })).toBeTruthy()
  })
})
