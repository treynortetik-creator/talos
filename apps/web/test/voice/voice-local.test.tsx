// Settings > Voice > "Voice on this Mac (free, private)": hidden on a Mac that does not list voice-local/1 (nothing is sent),
// otherwise status, a download with progress and a disk note, the picker, Play sample, the engine choice for an owner who has
// a voice command of their own, and Remove.
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VoiceOnThisMac } from '../../src/features/voice-local/VoiceOnThisMac.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'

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

describe('Voice on this Mac', () => {
  it('a Mac that does not list voice-local/1 gets a plain note and no controls, and nothing is sent', async () => {
    const client = createFakeClient({ noVoiceLocal: true })
    show(client)
    expect(await screen.findByText(/Update Talos on your Mac/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Download/ })).toBeNull()
    expect(client.fakeVoiceLocal.calls).toEqual([])
  })

  it('before the download: says the Mac voice is used, shows the size, and downloads with progress until Ready', async () => {
    const client = createFakeClient()
    show(client)
    expect(await screen.findByText(/built-in Mac voice/)).toBeTruthy()
    const btn = screen.getByRole('button', { name: /Download/ })
    expect(btn.textContent).toMatch(/1000 MB|1 GB/)
    await userEvent.click(btn)
    client.fakeVoiceLocal.progress(40, 'model')
    const bar = await screen.findByRole('progressbar')
    await waitFor(() => expect(bar.getAttribute('aria-valuenow')).toBe('40'))
    client.fakeVoiceLocal.finish()
    expect(await screen.findByText(/^Ready\./)).toBeTruthy()
    expect(screen.getByRole('button', { name: /Remove/ })).toBeTruthy()
  })

  it('not enough free disk: the button is off and says how much is needed', async () => {
    const client = createFakeClient()
    client.fakeVoiceLocal.setFree(300)
    show(client)
    const btn = (await screen.findByRole('button', { name: /Download/ })) as HTMLButtonElement
    expect(btn.disabled).toBe(true)
    expect(screen.getByText(/Not enough room/)).toBeTruthy()
  })

  it("a failed download shows the Mac's words and a Try again", async () => {
    const client = createFakeClient()
    show(client)
    await userEvent.click(await screen.findByRole('button', { name: /Download/ }))
    client.fakeVoiceLocal.fail('The download needs the internet once.')
    expect(await screen.findByText(/needs the internet once/)).toBeTruthy()
    expect(screen.getByRole('button', { name: /Try again/ })).toBeTruthy()
  })

  it('Remove is offered after a failed or half-finished download too, not only when Ready', async () => {
    const failed = createFakeClient()
    show(failed)
    await userEvent.click(await screen.findByRole('button', { name: /Download/ }))
    failed.fakeVoiceLocal.fail('The download needs the internet once.')
    expect(await screen.findByRole('button', { name: /Try again/ })).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: /Remove/ }))
    await waitFor(() => expect(failed.fakeVoiceLocal.status0().phase).toBe('not_installed'))
    cleanup()
    const partial = createFakeClient()
    partial.fakeVoiceLocal.partial()
    show(partial)
    expect(await screen.findByText(/not finished/)).toBeTruthy()
    expect(screen.getByRole('button', { name: /Try again/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Remove/ })).toBeTruthy()
  })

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

  it('an owner with their own voice command can choose which voice reads aloud; nobody else sees the choice', async () => {
    const own = createFakeClient()
    own.fakeVoiceLocal.setHasCommand(true)
    show(own)
    const engine = (await screen.findByLabelText('Which voice reads aloud')) as HTMLSelectElement
    await userEvent.selectOptions(engine, 'local')
    await waitFor(() => expect(own.fakeVoiceLocal.status0().engine).toBe('local'))
    cleanup()
    show(createFakeClient())
    await screen.findByLabelText('Voice')
    expect(screen.queryByLabelText('Which voice reads aloud')).toBeNull()
  })

  it('Remove asks the Mac to delete the download and goes back to the built-in voice', async () => {
    const client = createFakeClient()
    client.fakeVoiceLocal.finish()
    show(client)
    await userEvent.click(await screen.findByRole('button', { name: /Remove/ }))
    await waitFor(() => expect(client.fakeVoiceLocal.status0().phase).toBe('not_installed'))
    expect(await screen.findByText(/built-in Mac voice/)).toBeTruthy()
  })

  it('says once, in small text, that the audio still travels to the phone through the server', async () => {
    show(createFakeClient())
    expect(await screen.findByText(/through your Talos server/)).toBeTruthy()
  })
})

it('shows the sample failure sent by an otherwise ready Mac', async () => {
  const client = createFakeClient()
  client.fakeVoiceLocal.finish()
  const message = "The sample was made, but your Mac couldn't send it to the relay."
  vi.spyOn(client.fakeVoiceLocal, 'sample').mockResolvedValue({
    ...client.fakeVoiceLocal.status0(),
    message,
  })
  show(client)
  await userEvent.click(await screen.findByRole('button', { name: /Play sample/ }))
  expect(screen.queryByText(message)).toBeTruthy()
})

it('reports the configured command as the active engine before a local download', async () => {
  const client = createFakeClient()
  client.fakeVoiceLocal.setHasCommand(true)
  expect(client.fakeVoiceLocal.status0().using).toBe('command')
  show(client)
  const status = await screen.findByTestId('voice-local-status')
  expect(status.textContent).not.toMatch(/built-in Mac voice/)
})

it('discards a pending voice sample after leaving Settings', async () => {
  const { act } = await import('@testing-library/react')
  const client = createFakeClient()
  const sample = await client.fakeVoiceLocal.sample('af_heart')
  const pending = Promise.withResolvers<typeof sample>()
  vi.spyOn(client.fakeVoiceLocal, 'sample').mockReturnValue(pending.promise)
  const view = show(client)
  await userEvent.click(await screen.findByRole('button', { name: /Play sample/ }))
  view.unmount()
  await act(async () => {
    pending.resolve(sample)
  })
  expect(played).toHaveLength(0)
})

it('does not promise the peak install space back after a pre-download failure', async () => {
  const client = createFakeClient()
  client.fakeVoiceLocal.setFree(50)
  client.fakeVoiceLocal.fail('There is not enough free space: the voice needs about 1000 MB and 50 MB is free.')
  show(client)
  const button = await screen.findByRole('button', { name: /Remove/ })
  expect(button.textContent).not.toContain('1000 MB freed')
})
