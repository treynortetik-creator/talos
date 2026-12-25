// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  cleanup()
  window.history.replaceState({}, '', '/')
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

it('the Inbox has no row in the sidebar; its page still opens its settings', async () => {
  vi.stubEnv('VITE_FAKE', '1')
  vi.stubGlobal(
    'matchMedia',
    (media: string): MediaQueryList => ({
      matches: !media.includes('max-width'),
      media,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      onchange: null,
      dispatchEvent: () => true,
    }),
  )
  const oldScroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })

  try {
    const { App } = await import('../../src/App.tsx')
    const { createFakeClient } = await import('../../src/lib/fakeClient.ts')
    const { createMemoryStorage } = await import('../../src/lib/storage.ts')
    const user = userEvent.setup()
    window.history.replaceState({}, '', '/t/inbox')
    render(<App client={createFakeClient()} storage={createMemoryStorage()} />)

    const sidebar = await screen.findByRole('complementary', { name: 'Sidebar' })
    const threads = within(sidebar).getByRole('navigation', { name: 'Primary' })
    await within(threads).findByRole('link', { name: /General/ })
    expect(within(threads).queryByRole('link', { name: /Inbox/ })).toBeNull()

    await user.click(screen.getByTestId('thread-settings-trigger'))
    await user.click(await screen.findByRole('menuitem', { name: 'Thread settings' }))
    expect(window.location.pathname).toBe('/t/inbox/overview')
    await user.click(await screen.findByRole('tab', { name: 'Settings' }))
    const settings = within(await screen.findByTestId('thread-settings'))
    expect(settings.getByRole('group', { name: 'Notifications' })).toBeDefined()
    expect(settings.queryByTestId('own-session')).toBeNull()
  } finally {
    if (oldScroll) Object.defineProperty(Element.prototype, 'scrollIntoView', oldScroll)
    else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  }
})
