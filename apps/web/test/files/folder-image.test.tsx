import { act, fireEvent, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { ThreadFilesScreen } from '../../src/features/files/ThreadFiles.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

it('can retry an interrupted image GET while the Mac has not answered', async () => {
  renderWith(<ThreadFilesScreen />, setup(), '/files?t=general')
  fireEvent.click(await screen.findByRole('treeitem', { name: 'assets' }))
  fireEvent.click(await screen.findByRole('treeitem', { name: 'logo.png' }))
  const img = await screen.findByRole('img', { name: 'logo.png' })
  const original = img.getAttribute('src')
  fireEvent.error(img)
  const retry = screen.queryByRole('button', { name: /retry/i })
  expect(retry).toBeTruthy()
  fireEvent.click(retry!)
  expect(screen.getByAltText('logo.png').getAttribute('src')).not.toBe(original)
})

it('keeps a recovered folder image when an earlier Mac fetch completes late', async () => {
  const client = setup()
  renderWith(<ThreadFilesScreen />, client, '/files?t=general')
  fireEvent.click(await screen.findByRole('treeitem', { name: 'assets' }))
  fireEvent.click(await screen.findByRole('treeitem', { name: 'logo.png' }))
  const img = await screen.findByRole('img', { name: 'logo.png' })
  const mediaId = new URL(img.getAttribute('src')!, 'https://example.com').pathname.split('/').at(-1)!
  fireEvent.error(img)
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

  const retry = screen.getByRole('img', { name: 'logo.png' })
  const retrySrc = retry.getAttribute('src')
  fireEvent.error(retry)
  await act(async () => client.emit('media.ready', { media_id: mediaId } as never))
  const recovered = screen.getByRole('img', { name: 'logo.png' })
  const loadedSrc = recovered.getAttribute('src')
  expect(loadedSrc).not.toBe(retrySrc)
  fireEvent.load(recovered)
  await act(async () => client.emit('media.ready', { media_id: mediaId } as never))

  expect(screen.getByRole('img', { name: 'logo.png' }).getAttribute('src')).toBe(loadedSrc)
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
})
