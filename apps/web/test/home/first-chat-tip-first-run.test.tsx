// First day: the device is the agent's first, so Home hands over to setup. The one-time chat tip must still be there after.
import { READINESS_FEATURE } from '@talos-app/protocol'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { FirstRunGate } from '../../src/features/agent-config/FirstRun.tsx'
import { markFirstRun, resetFirstRun, useFirstRun } from '../../src/features/agent-config/firstRun.ts'
import { startSetup } from '../../src/features/agent-config/setupThread.ts'
import { HomeScreen } from '../../src/features/home/HomeScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { setup } from '../cards/helpers.tsx'

const reset = () => {
  resetFirstRun()
  localStorage.clear()
}
beforeEach(reset)
afterEach(() => {
  cleanup()
  reset()
})

type Client = ReturnType<typeof setup>

/** Paired, online and answered by the relay; `welcome` says whether both ends can check readiness (else the older flow). */
function ready(welcome: boolean): Client {
  const client = setup()
  const s = client.store.getState()
  const features = welcome ? [READINESS_FEATURE] : []
  client.store.setState({
    relayFeatures: features,
    presence: { ...s.presence, bridge_online: true, features },
    devicePinned: true,
    connection: 'online',
    readySeq: 1,
  })
  return client
}

const open = (client: Client) =>
  render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<HomeScreen />} />
          <Route path="/welcome" element={<p>welcome page</p>} />
          <Route path="/t/:id" element={<p>setup thread</p>} />
        </Routes>
        <FirstRunGate />
      </MemoryRouter>
    </ClientProvider>,
  )
const tip = () => screen.queryByText(/to start a chat/)
const seen = () => Object.keys(localStorage).filter((k) => k.startsWith('talos.firstChatTip.seen.'))

it('survives the hand-over to Welcome, then shows once', async () => {
  const client = ready(true)
  markFirstRun()
  const first = open(client)
  await waitFor(() => expect(screen.queryByText('welcome page')).not.toBeNull())
  expect(seen()).toEqual([])
  first.unmount()
  resetFirstRun() // setup is over; the owner opens Home
  const second = open(client)
  expect(tip()).not.toBeNull()
  second.unmount()
  open(client)
  expect(tip()).toBeNull()
})

it('survives the older hand-over, straight to the Setup thread', async () => {
  const client = ready(false)
  markFirstRun()
  const first = open(client)
  await waitFor(() => expect(screen.queryByText('setup thread')).not.toBeNull())
  expect(useFirstRun.getState()).toEqual({ stage: null, card: true })
  expect(seen()).toEqual([])
  first.unmount()
  open(client) // the setup card may still be open: Home shows the tip all the same
  expect(tip()).not.toBeNull()
})

it('waits while first run waits for the computer, and shows on the same Home when there is nothing to set up', async () => {
  const client = ready(true)
  client.store.setState((s) => ({ presence: { ...s.presence, bridge_online: false } }))
  markFirstRun()
  open(client)
  expect(tip()).toBeNull()
  expect(seen()).toEqual([])
  await act(() => startSetup(client)) // another device already made the Setup thread
  act(() => client.store.setState((s) => ({ presence: { ...s.presence, bridge_online: true } })))
  await waitFor(() => expect(tip()).not.toBeNull())
  expect(seen()).toHaveLength(1)
})

it('control: with no first run due the same Home shows the tip', () => {
  open(ready(true))
  expect(tip()).not.toBeNull()
})
