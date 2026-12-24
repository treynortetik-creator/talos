import { RELAY_STORAGE_LOW } from '@talos-app/protocol'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { UPLOAD_TEXT } from '../../src/features/files/FilesUpload.tsx'
import { ThreadFilesScreen } from '../../src/features/files/ThreadFiles.tsx'
import { TalosClientError } from '../../src/lib/client.ts'
import { HttpError } from '../../src/lib/http.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

it('explains an empty file and continues uploading the other files', async () => {
  const client = setup()
  const upload = client.uploadMedia.bind(client)
  const send = vi.spyOn(client, 'uploadMedia').mockImplementation((file, meta) => {
    if (!file.size) return Promise.reject(new Error('HTTP 400'))
    return upload(file, meta)
  })
  renderWith(<ThreadFilesScreen />, client, '/files?t=general')
  const files = [new File([], 'empty.txt'), new File(['a'], 'control.txt')]
  fireEvent.change(await screen.findByTestId('files-upload-input'), { target: { files } })
  await waitFor(() => expect(screen.getByTestId('files-upload-line').textContent).toMatch(/empty.txt.*is empty/i))
  expect(send.mock.calls.map(([file]) => file.size)).toEqual([1])
  expect(await screen.findByRole('treeitem', { name: 'control.txt' })).toBeTruthy()
})

it.each<[string, unknown, string]>([
  ['the relay has no room (507)', new HttpError(507, undefined, RELAY_STORAGE_LOW), RELAY_STORAGE_LOW.message],
  ['the daily limit', new HttpError(429, undefined, { error: 'daily_limit' }), 'daily upload limit reached'],
  ['the hourly limit', new HttpError(429, undefined, { error: 'rate_limited' }), 'hourly upload limit reached'],
  ['too large', new HttpError(413), 'Too big to send'],
  ['a refused type', new HttpError(415), "this file type isn't supported"],
  ['signed out', new HttpError(401, undefined, { error: 'unauthorized' }), 'you were signed out'],
  ['a server error with no reason', new HttpError(502), 'the server had a problem'],
  [
    'the client itself',
    new TalosClientError('too_large', 'Too big to send (max 50 MB).'),
    'Too big to send (max 50 MB).',
  ],
  ['no answer at all', new TypeError('Failed to fetch'), UPLOAD_TEXT.relay],
])('a file that did not go up says why: %s', async (_what, error, words) => {
  const client = setup()
  vi.spyOn(client, 'uploadMedia').mockRejectedValue(error)
  renderWith(<ThreadFilesScreen />, client, '/files?t=general')
  fireEvent.change(await screen.findByTestId('files-upload-input'), { target: { files: [new File(['a'], 'a.txt')] } })
  await waitFor(() => expect(screen.getByTestId('files-upload-line').textContent).toContain(words))
  const line = screen.getByTestId('files-upload-line').textContent
  expect(line).toMatch(/^a\.txt: /)
  if (words !== UPLOAD_TEXT.relay) expect(line).not.toContain(UPLOAD_TEXT.relay)
})
