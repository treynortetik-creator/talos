// @vitest-environment jsdom
// #1655: while the bridge reports Main stopped (presence.main), the thread screen says the agent is stopped and offers Start,
// sent as the owner's own signed `agent.recover` (start where the home supports it, else the restart every home has).
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { Banners } from '../../src/features/threads/Banners.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(cleanup)

const mount = (features: string[], main: string | undefined) => {
  const c = setup()
  c.store.setState((s) => ({
    connection: 'online',
    presence: { ...s.presence, bridge_online: true, last_seen: new Date().toISOString(), features, main } as never,
  }))
  renderWith(<Banners />, c)
  return c
}
const recoverFrames = (c: ReturnType<typeof setup>) => c.sent.filter((f) => f.type === 'agent.recover')

describe('the stopped banner', () => {
  it('says the agent is stopped and Start sends the owner start where the home supports it', async () => {
    const c = mount(['main-control/1'], 'stopped')
    expect((await screen.findByTestId('stopped-banner')).textContent).toContain('Your agent is stopped')
    await userEvent.click(await screen.findByRole('button', { name: 'Start' }))
    await waitFor(() => expect(recoverFrames(c).at(-1)).toMatchObject({ action: 'start', osig: expect.any(String) }))
  })

  it('on a home without main control Start is the restart every home has', async () => {
    const c = mount([], 'stopped')
    await userEvent.click(await screen.findByRole('button', { name: 'Start' }))
    await waitFor(() => expect(recoverFrames(c).at(-1)).toMatchObject({ action: 'restart' }))
  })

  it('a refusal shows its text and the button is usable again', async () => {
    const c = mount(['main-control/1'], 'stopped')
    c.failNextRecoverWith('Main stayed stopped because a newer Stop is standing.')
    await userEvent.click(await screen.findByRole('button', { name: 'Start' }))
    expect(await screen.findByText('Main stayed stopped because a newer Stop is standing.')).toBeTruthy()
    await userEvent.click(await screen.findByRole('button', { name: 'Start' })) // not stuck on "Starting…"
    await waitFor(() => expect(recoverFrames(c)).toHaveLength(2))
  })

  it('shows nothing while Main runs or when the bridge says nothing', async () => {
    mount(['main-control/1'], 'running')
    expect(screen.queryByTestId('stopped-banner')).toBeNull()
    cleanup()
    mount(['main-control/1'], undefined)
    expect(screen.queryByTestId('stopped-banner')).toBeNull()
  })
})

describe('the disconnected banner', () => {
  const down = (restart_helper: boolean) => {
    const c = setup()
    c.store.setState((s) => ({
      connection: 'online',
      presence: {
        ...s.presence,
        bridge_online: false,
        last_seen: new Date().toISOString(),
        ...(restart_helper ? { restart_helper } : {}),
      },
    }))
    renderWith(<Banners />, c)
  }
  it('with the Mac on, it says the agent is disconnected and links to the restart, never that the Mac is offline', async () => {
    down(true)
    const banner = await screen.findByTestId('mac-banner')
    expect(banner.textContent).toContain('Your agent is disconnected')
    expect(banner.textContent).not.toContain('offline')
    expect(screen.getByRole('link', { name: 'Restart' }).getAttribute('href')).toBe(
      '/settings/agent-threads?section=agent',
    )
  })
  it('with the Mac off, it says so and offers no restart', async () => {
    down(false)
    expect((await screen.findByTestId('mac-banner')).textContent).toContain('offline')
    expect(screen.queryByRole('link', { name: 'Restart' })).toBeNull()
  })
})
