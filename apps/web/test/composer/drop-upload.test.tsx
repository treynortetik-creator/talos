// Drop files on the chat -> the composer's attach flow; upload failures say why; paste image still attaches.
import { cleanup, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { DropZone } from '../../src/features/composer/DropZone.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { HttpError } from '../../src/lib/http.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const file = (name: string, type = 'text/plain', body = 'x') => new File([body], name, { type })
const dt = (files: File[], types: string[] = ['Files']) => ({ types, files, items: [], dropEffect: 'none' })

function mount(client = setup({})) {
  const view = render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <DropZone threadId="t1" data-testid="zone">
          <Composer threadId="t1" placeholder="Message" />
        </DropZone>
      </ClientProvider>
    </StorageProvider>,
  )
  return { client, ...view }
}

describe('drop to attach', () => {
  it('shows an overlay while files hover and attaches every dropped file as a chip', async () => {
    const { client } = mount()
    const up = vi.spyOn(client, 'uploadMedia')
    const zone = screen.getByTestId('zone')
    fireEvent.dragEnter(zone, { dataTransfer: dt([]) })
    expect(screen.getByTestId('drop-overlay')).toBeTruthy()
    fireEvent.drop(zone, { dataTransfer: dt([file('a.txt'), file('b.png', 'image/png')]) })
    expect(screen.queryByTestId('drop-overlay')).toBeNull()
    await waitFor(() => expect(up).toHaveBeenCalledTimes(2))
    expect(screen.getByText('a.txt')).toBeTruthy()
    expect(screen.getByText('b.png')).toBeTruthy()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' }).getAttribute('aria-disabled')).toBeNull())
  })

  it('a computer with a mouse whose primary pointer reads coarse can still drop files (#1690)', () => {
    vi.stubGlobal(
      'matchMedia',
      (q: string) =>
        ({ matches: q === '(pointer: coarse)' || q === '(any-pointer: fine)', media: q }) as MediaQueryList,
    )
    const { client } = mount()
    const up = vi.spyOn(client, 'uploadMedia')
    const zone = screen.getByTestId('zone')
    const ev = createEvent.drop(zone, { dataTransfer: dt([file('a.txt')]) })
    fireEvent(zone, ev)
    expect(ev.defaultPrevented).toBe(true) // else the browser navigates away to the file
    expect(up).toHaveBeenCalled()
  })

  it('shows the real reason when the upload is refused', async () => {
    const client = setup({})
    client.uploadMedia = async () => {
      throw new HttpError(507, undefined, { error: 'disk full' })
    }
    mount(client)
    fireEvent.drop(screen.getByTestId('zone'), { dataTransfer: dt([file('a.txt')]) })
    expect(await screen.findByText("Couldn't upload: the server is out of storage space")).toBeTruthy()
  })

  it('attaches a pasted image and inserts its caption', async () => {
    const { client } = mount()
    const up = vi.spyOn(client, 'uploadMedia')
    const message = screen.getByLabelText('Message') as HTMLTextAreaElement
    const caption = 'Meeting caption 🌙 שלום'
    fireEvent.paste(message, {
      clipboardData: {
        files: [file('shot.png', 'image/png')],
        getData: (type: string) => (type === 'text/plain' ? caption : ''),
      },
    })
    await waitFor(() => expect(up).toHaveBeenCalledTimes(1))
    expect(message.value).toBe(caption)
  })
})
