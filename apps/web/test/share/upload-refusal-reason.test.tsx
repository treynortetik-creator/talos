// The relay refuses a shared file: the /share page gives the relay's reason, not "try again" (#2335).
// The app's own upload code (socket-upload.ts) reads the answer.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, expect, it } from 'vitest'
import { ShareScreen } from '../../src/features/share/index.tsx'
import { memoryPendingStore } from '../../src/features/share/shareTarget.ts'
import { ClientProvider, TalosClientError } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createSocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'

afterEach(cleanup)

const GENERAL = "Couldn't send that. Your shared content is still here; try again."

/** Shares one photo and presses Send. `upload` answers the upload; without it the upload works. `sendError` fails the send. */
async function alertAfterSend(o: { upload?: () => Promise<Response>; sendError?: Error }) {
  const store = memoryPendingStore()
  const blob = new Blob(['x'], { type: 'image/jpeg' })
  await store.put({
    id: 'p1',
    at: Date.now(),
    files: [{ name: 'ticket.jpg', type: 'image/jpeg', size: blob.size, blob }],
  })
  const client = createFakeClient()
  if (o.upload) {
    const real = createSocketClient({ storage: createMemoryStorage(), fetchImpl: o.upload as typeof fetch })
    client.uploadMedia = (b, m) => real.uploadMedia(b, m)
  }
  if (o.sendError) client.sendOwnerFrame = () => Promise.reject(o.sendError)
  render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={['/share?pending=p1']}>
        <Routes>
          <Route path="/share" element={<ShareScreen store={store} />} />
        </Routes>
      </MemoryRouter>
    </ClientProvider>,
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Send' }))
  const text = (await screen.findByRole('alert')).textContent
  expect(client.sent).toHaveLength(0)
  expect(await store.get('p1')).toBeDefined() // the share is kept
  expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(false)
  return text
}
const refuse = (error: string, status: number) => async () => Response.json({ error }, { status })

it.each([
  ['daily_limit', 429, "Couldn't upload: daily upload limit reached. Your shared content is still here."],
  [
    'rate_limited',
    429,
    "Couldn't upload: hourly upload limit reached, try again in a while. Your shared content is still here.",
  ],
  ['too_large', 413, 'Too big to send (max 50 MB). Your shared content is still here.'],
])('names the reason for %s', async (error, status, want) => {
  expect(await alertAfterSend({ upload: refuse(error, status) })).toBe(want)
})

it('control: an upload that never got there keeps the general line', async () => {
  const upload = async () => {
    throw new TypeError('Failed to fetch')
  }
  expect(await alertAfterSend({ upload })).toBe(GENERAL)
})

it('control: a send that fails after the upload is not called an upload failure', async () => {
  const sendError = new TalosClientError('rate_limited', 'Too many messages. Wait a minute.')
  expect(await alertAfterSend({ sendError })).toBe('Too many messages. Wait a minute.')
  cleanup()
  expect(await alertAfterSend({ sendError: new Error('the answer was lost') })).toBe(GENERAL)
})
