import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VoiceOnThisMac } from '../../src/features/voice-local/VoiceOnThisMac.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'

// Settings > Voice > "Voice on your Mac (free, private)": hidden on a Mac that does not list voice-local/1 (nothing is sent),
// otherwise status, a download with progress and a disk note, the picker, Play sample, the engine choice for an owner who has
// a voice command of their own, and Remove.
describe('voice local', () => {
  const played: string[] = []
  beforeEach(() => {
    played.length = 0
    vi.stubGlobal(
      'Audio',
      class {
        src: string
        constructor(src: string) {
          this.src = src
        }
        play() {
          played.push(this.src)
          return Promise.resolve()
        }
        pause() {}
        addEventListener() {}
        removeEventListener() {}
      },
    )
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })
  const show = (client: FakeClient) =>
    render(
      <ClientProvider client={client}>
        <VoiceOnThisMac readOnly={false} pollMs={10} />
      </ClientProvider>,
    )

  describe('Voice on your Mac', () => {
    it('the picker saves the voice, and Play sample plays what the Mac made for that voice', async () => {
      const client = createFakeClient()
      show(client)
      const pick = (await screen.findByLabelText('Voice')) as HTMLSelectElement
      expect(pick.options.length).toBe(6)
      await userEvent.selectOptions(pick, 'bm_george')
      await waitFor(() => expect(client.fakeVoiceLocal.status0().voice).toBe('bm_george'))
      await userEvent.click(screen.getByRole('button', { name: /Play sample/ }))
      await waitFor(() => expect(played.length).toBe(1))
      expect(client.fakeVoiceLocal.calls).toContain('sample:bm_george')
    })
  })
})
