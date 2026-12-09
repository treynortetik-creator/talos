import { newId } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)
afterEach(() => vi.unstubAllGlobals())

it('Back from an image returns to its source and the next Back leaves the thread', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  )
  const client = setup()
  await client.sendMessage({
    threadId: 'general',
    text: 'Photo',
    attachments: [
      {
        name: 'photo.png',
        kind: 'image',
        mime: 'image/png',
        role: 'attachment',
        size: 10,
        media_id: newId('md'),
        sha256: 'a'.repeat(64),
      },
    ],
  })
  const router = createMemoryRouter(
    [
      { path: '/', element: <p>Home</p> },
      { path: '/t/:thread', element: <ThreadScreen /> },
    ],
    { initialEntries: ['/', '/t/general'] },
  )
  render(
    <ClientProvider client={client}>
      <RouterProvider router={router} />
    </ClientProvider>,
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Open image photo.png' }))
  expect(await screen.findByTestId('image-viewer')).toBeTruthy()
  await act(() => router.navigate(-1))
  expect(router.state.location.pathname).toBe('/t/general')
  expect(screen.queryByTestId('image-viewer')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Open image photo.png' }))
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  await act(() => router.navigate(-1))
  expect(router.state.location.pathname).toBe('/')
})
