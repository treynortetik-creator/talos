// Exit on /drive always leaves. With the Mac or the connection gone the driving-off patch fails; on the iPhone Home Screen app
// there is no back button, so a screen that stays put would trap the owner. The failure is said aloud (assertive) instead.
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DriveOffNotice } from '../../src/features/drive/DriveOffNotice.tsx'
import { DRIVING_FAILED } from '../../src/features/drive/driving.ts'
import { DriveScreen } from '../../src/features/drive/index.tsx'
import { getDrive } from '../../src/features/drive/instance.ts'
import * as announceMod from '../../src/lib/announce.ts'
import { ANNOUNCER_ID } from '../../src/lib/announce.ts'
import { ClientProvider, TalosClientError } from '../../src/lib/client.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'
import { setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  setPlatform(webPlatform)
})

const Where = () => <div data-testid="where">{useLocation().pathname}</div>

describe('/drive Exit when driving cannot be turned off', () => {
  it('still goes home, and says the failure', async () => {
    setPlatform({ ...webPlatform, wakeLock: { acquire: async () => () => {} } })
    const client = setup()
    client.store.setState((s) => ({
      ...s,
      config: s.config && {
        ...s.config,
        voice_notes: { ...s.config.voice_notes, driving_until: new Date(Date.now() + 3_600_000).toISOString() },
      },
    }))
    client.patchConfig = async () => {
      throw new TalosClientError('mac_offline')
    }
    render(
      <MemoryRouter initialEntries={['/drive']}>
        <ClientProvider client={client}>
          <Where />
          <DriveOffNotice />
          <Routes>
            <Route path="/drive" element={<DriveScreen />} />
            <Route path="/" element={<div>home</div>} />
          </Routes>
        </ClientProvider>
      </MemoryRouter>,
    )
    await act(async () => {
      await userEvent.click(screen.getByRole('button', { name: 'Exit' }))
    })
    expect(screen.getByTestId('where').textContent).toBe('/')
    const said = document.getElementById(ANNOUNCER_ID)?.textContent ?? ''
    expect(said).toContain(DRIVING_FAILED.slice(0, 20))
    // and this phone stops being the one that reads replies aloud, though driving is still on at the relay
    expect(getDrive(client).controller.isLocal()).toBe(false)
    expect(client.store.getState().config?.voice_notes.driving_until).not.toBeNull()
  })

  it('shows a visible notice that retries, then "still on" with Try again, without a second announcement', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const spy = vi.spyOn(announceMod, 'announce')
    try {
      setPlatform({ ...webPlatform, wakeLock: { acquire: async () => () => {} } })
      const client = setup()
      client.store.setState((s) => ({
        ...s,
        config: s.config && {
          ...s.config,
          voice_notes: { ...s.config.voice_notes, driving_until: new Date(Date.now() + 3_600_000).toISOString() },
        },
      }))
      let patches = 0
      client.patchConfig = async () => {
        patches += 1
        throw new TalosClientError('internal')
      }
      render(
        <MemoryRouter initialEntries={['/drive']}>
          <ClientProvider client={client}>
            <DriveOffNotice />
            <Routes>
              <Route path="/drive" element={<DriveScreen />} />
              <Route path="/" element={<div>home</div>} />
            </Routes>
          </ClientProvider>
        </MemoryRouter>,
      )
      await act(async () => {
        screen.getByRole('button', { name: 'Exit' }).click()
      })
      expect(spy.mock.calls.map((c) => c[1])).toEqual(['drive-exit']) // Exit's one announcement, none from the notice
      const note = screen.getByTestId('drive-off-notice')
      expect(note.textContent).toBe("Couldn't turn driving off on your Mac. Trying again.")
      expect(note.closest('[role]')).toBeNull() // plain text: Exit's own announcement is the one a screen reader hears
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
      const before = patches
      for (const ms of [5_000, 15_000, 45_000]) await act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
      expect(patches).toBe(before + 3)
      expect(screen.getByTestId('drive-off-notice').textContent).toContain('Driving is still on at your Mac.')
      await act(async () => {
        screen.getByRole('button', { name: 'Try again' }).click()
      })
      expect(patches).toBe(before + 4)
      expect(spy.mock.calls.map((c) => c[1])).toEqual(['drive-exit', 'drive-off']) // and one "still on"
    } finally {
      spy.mockRestore()
      vi.useRealTimers()
    }
  })
})
