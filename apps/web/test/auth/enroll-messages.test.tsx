import { newEnrollCode } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EnrollPage } from '../../src/features/auth/EnrollPage.tsx'
import { LoginPage } from '../../src/features/auth/LoginPage.tsx'
import { StorageRecovery, whereAmI } from '../../src/features/auth/StorageRecovery.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { getPlatform, setPlatform, webPlatform } from '../../src/lib/platform.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'

// #1222: on an iPhone in a Safari tab the setup card offers [Copy link]. When the browser refuses the copy (permission
// denied, no clipboard object, writeText rejects) the card must say so and show the link to copy by hand. A copy that works
// still says "Copied". The real EnrollPage and web clipboard adapter; only navigator.clipboard and the iPhone check are stubbed.
describe('enroll copy denied', () => {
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
      screen.getByRole('button', { name: 'Copy link' }).click()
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
    })
  })
})

// #936: after Copy link says "Copied", a replacement link opened in the same tab changes only the address fragment.
// The card must offer Copy link again, because the clipboard still holds the previous link.
describe('enroll copy replaced link', () => {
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
    it('resets Copied to Copy link', async () => {
      render(
        <ClientProvider client={createFakeClient() as never}>
          <MemoryRouter>
            <EnrollPage />
          </MemoryRouter>
        </ClientProvider>,
      )
      await act(async () => {
        screen.getByRole('button', { name: 'Copy link' }).click()
      })
      expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy()
      await act(async () => {
        history.replaceState(null, '', `/enroll#${newEnrollCode()}`)
        dispatchEvent(new HashChangeEvent('hashchange'))
      })
      expect(screen.getByRole('button', { name: 'Copy link' })).toBeTruthy()
      expect(screen.queryByText('Copied')).toBeNull()
    })
  })
})

// #851: an iPhone browser that opens setup from the sign-in screen has no setup link yet. The Home Screen page
// must not offer a Copy button without a link, nor say to paste; it says where the link comes from instead.
describe('enroll ios no link', () => {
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
})

// #937: when the browser denies clipboard reading, "Paste setup link" must say the clipboard could not be read and point at the
// entry field, not call the (unseen) link invalid. A readable clipboard with junk still gets "doesn't look like a setup link".
describe('enroll paste blocked', () => {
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
})

// #950: a sign-in tab left open while another tab finished pairing must notice the signed-in session and go into the app.
describe('login leave if paired', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  const me = (status: number, body: unknown) => async () =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

  function renderLogin(deviceKey: () => Promise<unknown>) {
    const client = { ...createFakeClient(), deviceKey }
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client as never}>
          <MemoryRouter initialEntries={['/login']}>
            <Routes>
              <Route path="/login" element={<LoginPage />} />
              <Route path="/" element={<p>Home screen</p>} />
            </Routes>
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
  }

  describe('sign-in page when this browser is already paired', () => {
    it('goes into the app when /api/me says the device is pinned and its key reads', async () => {
      vi.stubGlobal('fetch', vi.fn(me(200, { device_pinned: true })))
      renderLogin(async () => ({ id: 'dev_1' }))
      expect(await screen.findByText('Home screen')).toBeTruthy()
    })

    // review R1-1: none of these may leave sign-in (the hook needs device_pinned === true AND a key that reads)
    it.each([
      ['pinned, but no key here', { device_pinned: true }, async () => null],
      ['pinned, but the key read throws', { device_pinned: true }, async () => Promise.reject(new Error('unreadable'))],
      ['not pinned, though a key reads', { device_pinned: false }, async () => ({ id: 'dev_1' })],
    ])('stays on sign-in when %s', async (_name, body, deviceKey) => {
      vi.stubGlobal('fetch', vi.fn(me(200, body)))
      const read = vi.fn(deviceKey)
      renderLogin(read)
      await waitFor(() => expect(fetch).toHaveBeenCalled())
      await new Promise((r) => setTimeout(r, 50))
      expect(screen.getByText('Sign in')).toBeTruthy()
      expect(screen.queryByText('Home screen')).toBeNull()
    })

    it('stays on sign-in when signed out', async () => {
      vi.stubGlobal('fetch', vi.fn(me(401, { error: 'unauthorized' })))
      renderLogin(async () => ({ id: 'dev_1' }))
      await waitFor(() => expect(fetch).toHaveBeenCalled())
      await new Promise((r) => setTimeout(r, 50))
      expect(screen.getByText('Sign in')).toBeTruthy()
      expect(screen.queryByText('Home screen')).toBeNull()
    })
  })
})

// The screens the session gate shows when the device's own storage will not open, hangs, or a wipe cannot finish. The
// owner always has a way out: Try again (which starts again, and on the wipe screen runs the wipe that was owed), and plain
// instructions for clearing this device's data. These screens never delete the device database themselves.
describe('storage recovery', () => {
  afterEach(cleanup)

  describe('StorageRecovery', () => {
    it('while storage has not answered, says so and offers Try again and the instructions at once (no timer decides)', () => {
      render(<StorageRecovery kind="opening" where="browser" onRetry={vi.fn()} />)
      expect(screen.getByText(/still opening/i)).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
      expect(screen.getByText(/clear this site's data/i)).toBeTruthy()
    })

    it('has no button that deletes anything: Try again is the only control', () => {
      for (const kind of ['opening', 'storage', 'wipe'] as const) {
        render(<StorageRecovery kind={kind} where="browser" onRetry={vi.fn()} />)
        expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Try again'])
        cleanup()
      }
    })

    it('in a browser, says what clearing deletes, that it hits every Talos tab, and to close the other tabs first', () => {
      render(<StorageRecovery kind="storage" where="browser" onRetry={vi.fn()} />)
      const text = document.body.textContent ?? ''
      expect(text).toMatch(/unsent messages/i)
      expect(text).not.toMatch(/voice notes/i) // voice input is archived (docs/archived/voice.md): none can be waiting
      expect(text).toMatch(/chats saved on this device/i)
      expect(text).toMatch(/this device's sign-in/i)
      expect(text).toMatch(/connect this device again/i)
      expect(text).toMatch(/every Talos tab in this browser/i)
      expect(text).toMatch(/close Talos in every other tab/i)
    })

    it.each([['opening'], ['storage']] as const)(
      'on the %s screen the iPhone and Mac apps are told to restart the app first, with no talk of other tabs',
      (kind) => {
        for (const where of ['iphone', 'mac'] as const) {
          render(<StorageRecovery kind={kind} where={where} onRetry={vi.fn()} />)
          const main = screen.getByRole(kind === 'opening' ? 'status' : 'alert').textContent ?? ''
          expect(main).toMatch(/restart the app/i)
          expect(main).not.toMatch(/tabs/i)
          cleanup()
        }
      },
    )

    it('in the iPhone app, says to delete the app and install it again, with no browser steps', () => {
      render(<StorageRecovery kind="storage" where="iphone" onRetry={vi.fn()} />)
      const text = document.body.textContent ?? ''
      expect(text).toMatch(/delete the talos app/i)
      expect(text).toMatch(/install it again/i)
      expect(text).not.toMatch(/browser/i)
      expect(text).not.toMatch(/other tab/i)
      expect(text).toMatch(/unsent messages, chats saved on this device and this device's sign-in/i)
      expect(text).toMatch(/connect this device again/i)
    })

    it('knows the iPhone app and the Mac app from a browser, so each gets its own steps', () => {
      const mac: Record<string, unknown> = {
        webkit: { messageHandlers: { talos: { postMessage() {} } } },
        navigator: { userAgent: 'Mozilla/5.0 TalosDesktop/1.0' },
      }
      mac.top = mac
      expect(whereAmI({ Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios' } })).toBe('iphone')
      expect(whereAmI(mac)).toBe('mac')
      expect(whereAmI({})).toBe('browser')
    })

    it('in the Mac app, points at Disconnect this Mac', () => {
      render(<StorageRecovery kind="storage" where="mac" onRetry={vi.fn()} />)
      const text = document.body.textContent ?? ''
      expect(text).toMatch(/Disconnect this Mac/)
      expect(text).toMatch(/revokes this Mac/i)
      expect(text).toMatch(/new setup code/i)
      expect(text).toMatch(/unsent messages, chats saved on this device and this device's sign-in/i)
      expect(text).not.toMatch(/browser/i)
    })

    it('a pending wipe that kept the queue (session only expired) does not claim the owner signed out', () => {
      render(<StorageRecovery kind="wipe" wipeMode="keep" where="browser" onRetry={vi.fn()} />)
      expect(screen.queryByText(/you signed out here/i)).toBeNull()
      expect(screen.getByText(/you were signed out/i)).toBeTruthy()
      expect(screen.getByText(/unsent messages are kept/i)).toBeTruthy()
    })

    it('a pending wipe of everything still says the owner signed out', () => {
      render(<StorageRecovery kind="wipe" wipeMode="all" where="browser" onRetry={vi.fn()} />)
      expect(screen.getByText(/you signed out here/i)).toBeTruthy()
    })
  })
})
