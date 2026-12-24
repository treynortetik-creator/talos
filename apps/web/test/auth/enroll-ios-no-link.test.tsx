// #851: an iPhone browser that opens setup from the sign-in screen has no setup link yet. The Home Screen page
// must not offer a Copy button without a link, nor say to paste; it says where the link comes from instead.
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
  it('with no setup link: no Copy button and nothing to paste; it says where the link comes from', () => {
    const t = page('')
    expect(t).toContain('on your Home Screen')
    expect(screen.queryByRole('button', { name: 'Copy link' })).toBeNull()
    expect(t).not.toContain('and paste')
    expect(t).toMatch(/on a Mac, open the Talos app/)
  })
})
