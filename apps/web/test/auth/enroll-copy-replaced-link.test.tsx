// #936: after Copy setup link says "Copied", a replacement link opened in the same tab changes only the address fragment.
// The card must offer Copy setup link again, because the clipboard still holds the previous link.
import { newEnrollCode } from '@talos-app/protocol'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EnrollPage } from '../../src/features/auth/EnrollPage.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'

beforeEach(() => {
  history.replaceState(null, '', `/enroll#${newEnrollCode()}`)
  setPlatform({ ...webPlatform, isIos: () => true, installState: () => 'browser' })
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn(async () => {}) } })
})
afterEach(() => {
  cleanup()
  setPlatform(webPlatform)
  vi.unstubAllGlobals()
})

describe('replacement setup link in the same tab', () => {
  it('resets Copied to Copy setup link', async () => {
    render(
      <ClientProvider client={createFakeClient() as never}>
        <MemoryRouter>
          <EnrollPage />
        </MemoryRouter>
      </ClientProvider>,
    )
    await act(async () => {
      screen.getByRole('button', { name: 'Copy setup link' }).click()
    })
    expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy()
    await act(async () => {
      history.replaceState(null, '', `/enroll#${newEnrollCode()}`)
      dispatchEvent(new HashChangeEvent('hashchange'))
    })
    expect(screen.getByRole('button', { name: 'Copy setup link' })).toBeTruthy()
    expect(screen.queryByText('Copied')).toBeNull()
  })
})
