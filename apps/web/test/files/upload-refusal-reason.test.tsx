// The relay refuses an upload into a thread's folder: the line gives the relay's reason, not "didn't reach Talos" (#2335).
// The app's own upload code (socket-upload.ts) reads the answer.
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { expect, it } from 'vitest'
import { ThreadFilesScreen } from '../../src/features/files/ThreadFiles.tsx'
import { createSocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

async function lineAfter(fetchImpl: () => Promise<Response>, names = ['a.txt']): Promise<string> {
  const client = setup()
  const real = createSocketClient({ storage: createMemoryStorage(), fetchImpl: fetchImpl as typeof fetch })
  client.uploadMedia = (f, m) => real.uploadMedia(f, m)
  renderWith(<ThreadFilesScreen />, client, '/files?t=general')
  const files = names.map((n) => new File(['x'], n))
  fireEvent.change(await screen.findByTestId('files-upload-input'), { target: { files } })
  const line = await screen.findByRole('alert')
  await waitFor(() => expect(line.textContent).not.toMatch(/Uploading/))
  return line.textContent ?? ''
}
const refuse = (error: string, status: number) => async () => Response.json({ error }, { status })

it.each([
  ['daily_limit', 429, "a.txt: Couldn't upload: daily upload limit reached"],
  ['rate_limited', 429, "a.txt: Couldn't upload: hourly upload limit reached, try again in a while"],
  ['file_type_not_allowed', 415, "a.txt: Couldn't upload: this file type isn't supported"],
  ['too_large', 413, 'a.txt: Too big to send (max 50 MB)'],
])('names the reason for %s', async (error, status, want) => {
  expect(await lineAfter(refuse(error, status))).toBe(want)
})
