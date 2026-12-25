// @vitest-environment-options {"url":"https://talos.example.com/"}
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from '../../src/App.tsx'
import { getPlatform } from '../../src/lib/platform.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { setup } from '../cards/helpers.tsx'

const path = '/join#c=ExampleInviteCode1234'
function openInvite(location: string) {
  window.history.replaceState({}, '', location)
  render(<App client={setup()} storage={createMemoryStorage()} />)
}
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  window.history.replaceState({}, '', '/')
})

it('opens the emailed invite before login and copies it for Mac setup', async () => {
  const write = vi.spyOn(getPlatform().clipboard, 'write').mockResolvedValue(true)
  openInvite(path)
  // the download address never carries the invite
  const download = await screen.findByRole('link', { name: 'Download Talos for Mac' })
  expect(download.getAttribute('href')).toBe('/download/mac')
  fireEvent.click(await screen.findByRole('button', { name: 'Copy invite link' }))
  expect(write).toHaveBeenCalledWith(`https://talos.example.com${path}`)
  expect(await screen.findByText('Invite link copied.')).toBeTruthy()
})

it.each(['/join', '/join#c=short', '/join?code=ExampleInviteCode1234'])(
  'explains an incomplete invite at %s',
  async (location) => {
    openInvite(location)
    expect(await screen.findByText(/ask the person who invited you/i)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Copy invite link' })).toBeNull()
  },
)

it('a copy the browser refused is not called copied: it says where to copy by hand', async () => {
  vi.spyOn(getPlatform().clipboard, 'write').mockResolvedValue(false)
  openInvite(path)
  fireEvent.click(await screen.findByRole('button', { name: 'Copy invite link' }))
  expect(await screen.findByText(/copy the link from the address bar/i)).toBeTruthy()
})

it('copies the current invite when another email link opens in the same tab', async () => {
  const write = vi.spyOn(getPlatform().clipboard, 'write').mockResolvedValue(true)
  openInvite(path)
  fireEvent.click(await screen.findByRole('button', { name: 'Copy invite link' }))
  await screen.findByText('Invite link copied.')
  const next = '/join#c=AnotherInviteCode1234'
  await act(() => {
    window.history.pushState({}, '', next)
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  expect(screen.queryByText('Invite link copied.')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Copy invite link' }))
  expect(write).toHaveBeenLastCalledWith(`https://talos.example.com${next}`)
})
