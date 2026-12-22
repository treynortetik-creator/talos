import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ThreadFilesScreen } from '../../src/features/files/ThreadFiles.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

beforeEach(() => {
  // the relay no longer holds the file: the probe a load error makes answers 410, which is what makes the app ask the Mac
  vi.stubGlobal('fetch', async () => new Response(null, { status: 410 }))
})
afterEach(() => vi.unstubAllGlobals())

/** Lets the relay probe a load error makes finish. */
const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve()
  })

it('can retry an interrupted image GET while the Mac has not answered', async () => {
  renderWith(<ThreadFilesScreen />, setup(), '/files?t=general')
  fireEvent.click(await screen.findByRole('treeitem', { name: 'assets' }))
  fireEvent.click(await screen.findByRole('treeitem', { name: 'logo.png' }))
  const img = await screen.findByRole('img', { name: 'logo.png' })
  const original = img.getAttribute('src')
  fireEvent.error(img)
  await settle()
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
  await settle()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

  const retry = screen.getByRole('img', { name: 'logo.png' })
  const retrySrc = retry.getAttribute('src')
  fireEvent.error(retry)
  await settle()
  await act(async () => client.emit('media.ready', { media_id: mediaId } as never))
  const recovered = screen.getByRole('img', { name: 'logo.png' })
  const loadedSrc = recovered.getAttribute('src')
  expect(loadedSrc).not.toBe(retrySrc)
  fireEvent.load(recovered)
  await act(async () => client.emit('media.ready', { media_id: mediaId } as never))

  expect(screen.getByRole('img', { name: 'logo.png' }).getAttribute('src')).toBe(loadedSrc)
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
})
