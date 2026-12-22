// First day: the owner taps "Turn on notifications" on Home in a browser, and it does not work. The card stays and says so (#2238).
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { HomeScreen } from '../../src/features/home/HomeScreen.tsx'
import { disablePush, isPushOff, usePushState } from '../../src/features/pwa/push.ts'
import { getPlatform, type PushPermission } from '../../src/lib/platform.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  usePushState.setState({ permission: 'default', off: false, refreshFailed: false, busy: false, message: null })
})

const SUB = { endpoint: 'https://push.example/1', keys: { p256dh: 'p', auth: 'a' } }
const FAILED = "Couldn't turn notifications on."
const REFUSED = 'Notifications are off for this app.'

/** A browser that has not been asked yet and answers the prompt with `answer`. */
function browser(answer: PushPermission) {
  const b = { permission: 'default' as PushPermission }
  const push = getPlatform().push
  vi.spyOn(push, 'permission').mockImplementation(() => b.permission)
  vi.spyOn(push, 'subscribe').mockImplementation(async () => {
    b.permission = answer
    return answer === 'granted' ? SUB : null
  })
  vi.spyOn(push, 'resubscribe').mockImplementation(async () => (b.permission === 'granted' ? SUB : null))
  vi.spyOn(push, 'unsubscribe').mockResolvedValue()
  return b
}

/** The relay: /api/me always answers, every other call gets whatever `answer` returns. */
function relay(answer: () => Response | Promise<Response>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (u: string) =>
      String(u).includes('/api/me')
        ? new Response(JSON.stringify({ vapid_public_key: 'k' }), { status: 200 })
        : answer(),
    ),
  )
}

const settled = (message: string) =>
  waitFor(() => {
    expect(usePushState.getState().message).toBe(message)
    expect(usePushState.getState().busy).toBe(false)
  })

it('Turn on allowed by the browser but refused by the server: Home says so and lets the owner try again', async () => {
  browser('granted')
  relay(() => new Response('{}', { status: 503 }))
  renderWith(<HomeScreen />, setup({}))
  fireEvent.click(await screen.findByTestId('setup-enable'))
  await settled(FAILED)
  expect(isPushOff()).toBe(true) // notifications are off on this device, and stay off on every later open
  expect(screen.queryByText(FAILED)).not.toBeNull()
  expect((screen.getByTestId('setup-enable') as HTMLButtonElement).disabled).toBe(false)
})

it('the retry keeps the card up while it runs, and the card goes once notifications are on', async () => {
  browser('granted')
  let answer: () => Response | Promise<Response> = () => new Response('{}', { status: 503 })
  relay(() => answer())
  renderWith(<HomeScreen />, setup({}))
  fireEvent.click(await screen.findByTestId('setup-enable'))
  await settled(FAILED)

  let release: (r: Response) => void = () => {}
  const held = new Promise<Response>((r) => {
    release = r
  })
  const post = vi.fn(() => held)
  answer = post
  fireEvent.click(screen.getByTestId('setup-enable'))
  await waitFor(() => expect(post).toHaveBeenCalled())
  expect((screen.getByTestId('setup-enable') as HTMLButtonElement).disabled).toBe(true)
  release(new Response('{}', { status: 200 }))
  await waitFor(() => expect(screen.queryByTestId('setup-card')).toBeNull())
  expect(isPushOff()).toBe(false)
})

it('Turn on refused in the browser prompt: Home says notifications are off and how to undo it, with no dead button', async () => {
  const b = browser('denied')
  relay(() => new Response('{}', { status: 200 }))
  renderWith(<HomeScreen />, setup({}))
  fireEvent.click(await screen.findByTestId('setup-enable'))
  await settled(REFUSED)
  expect(screen.queryByText(REFUSED)).not.toBeNull()
  expect(screen.getByTestId('setup-card').textContent).toContain('device settings')
  expect(screen.queryByTestId('setup-enable')).toBeNull() // the browser will not ask a second time
  expect(screen.queryByRole('button', { name: 'Open Settings' })).not.toBeNull()
  expect(screen.queryByRole('button', { name: 'Not now' })).not.toBeNull()

  // Unblocked in the browser: the button is back.
  b.permission = 'default'
  act(() => usePushState.getState().refresh())
  expect(screen.queryByTestId('setup-enable')).not.toBeNull()
})

it('a Turn off after a Turn on that worked does not bring the card back', async () => {
  browser('granted')
  relay(() => new Response('{}', { status: 200 }))
  renderWith(<HomeScreen />, setup({}))
  fireEvent.click(await screen.findByTestId('setup-enable'))
  await settled('Notifications are on.')
  expect(screen.queryByTestId('setup-card')).toBeNull()
  await act(() => disablePush())
  expect(isPushOff()).toBe(true)
  expect(screen.queryByTestId('setup-card')).toBeNull()
})

it('no card for a device the owner switched off, or one blocked before any tap', () => {
  const b = browser('granted')
  b.permission = 'granted'
  localStorage.setItem('talos.push.off', '1')
  const v = renderWith(<HomeScreen />, setup({}))
  expect(screen.queryByTestId('setup-card')).toBeNull()
  v.unmount()
  localStorage.clear()
  b.permission = 'denied'
  renderWith(<HomeScreen />, setup({}))
  expect(screen.queryByTestId('setup-card')).toBeNull()
})
