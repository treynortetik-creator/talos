// #1222: on an iPhone in a Safari tab the setup card offers [Copy setup link]. When the browser refuses the copy (permission
// denied, no clipboard object, writeText rejects) the card must say so and show the link to copy by hand. A copy that works
// still says "Copied". The real EnrollPage and web clipboard adapter; only navigator.clipboard and the iPhone check are stubbed.
import { newEnrollCode } from '@talos-app/protocol'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EnrollPage } from '../../src/features/auth/EnrollPage.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'

function renderCard() {
  render(
    <ClientProvider client={createFakeClient() as never}>
      <MemoryRouter>
        <EnrollPage />
      </MemoryRouter>
    </ClientProvider>,
  )
}

async function tapCopy() {
  await act(async () => {
    screen.getByRole('button', { name: 'Copy setup link' }).click()
  })
}

beforeEach(() => {
  history.replaceState(null, '', `/enroll#${newEnrollCode()}`)
  setPlatform({ ...webPlatform, isIos: () => true, installState: () => 'browser' })
})
afterEach(() => {
  cleanup()
  setPlatform(webPlatform)
  vi.unstubAllGlobals()
})

describe('iPhone setup card when the browser blocks copying', () => {
  it('writeText rejects: says it could not copy and shows the link to copy by hand', async () => {
    vi.stubGlobal('navigator', {
      ...navigator,
      clipboard: { writeText: vi.fn(async () => Promise.reject(new Error('NotAllowedError'))) },
    })
    renderCard()
    await tapCopy()
    expect(screen.getByRole('alert').textContent).toMatch(/could not copy/i)
    const field = screen.getByLabelText('Setup link') as HTMLInputElement
    expect(field.readOnly).toBe(true)
    expect(field.value).toBe(location.href)
    expect(screen.queryByText('Copied')).toBeNull()
    expect(document.body.textContent).not.toMatch(/Tap Copy setup link below/)
  })

  it('no clipboard object at all: same message and field', async () => {
    vi.stubGlobal('navigator', { ...navigator, clipboard: undefined })
    renderCard()
    await tapCopy()
    expect(screen.getByRole('alert').textContent).toMatch(/could not copy/i)
    expect((screen.getByLabelText('Setup link') as HTMLInputElement).value).toBe(location.href)
  })

  it('a copy that works still says Copied, with no message and no field', async () => {
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    renderCard()
    expect(screen.queryByLabelText('Setup link')).toBeNull()
    await tapCopy()
    expect(writeText).toHaveBeenCalledWith(location.href)
    expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByLabelText('Setup link')).toBeNull()
  })

  it('a second tap that works clears an earlier failure', async () => {
    const writeText = vi.fn(async () => {})
    writeText.mockRejectedValueOnce(new Error('NotAllowedError'))
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    renderCard()
    await tapCopy()
    expect(screen.getByRole('alert')).toBeTruthy()
    await tapCopy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy()
  })
})
