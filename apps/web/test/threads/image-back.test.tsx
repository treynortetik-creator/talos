import { newId } from '@talos-app/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { BrowserRouter, Route, Routes } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)
afterEach(() => vi.unstubAllGlobals())

const settle = () => new Promise((r) => setTimeout(r, 50))

async function open() {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  )
  history.pushState(null, '', '/')
  history.pushState(null, '', '/t/general')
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
  render(
    <ClientProvider client={client}>
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<p>Home</p>} />
          <Route path="/t/:thread" element={<ThreadScreen />} />
        </Routes>
      </BrowserRouter>
    </ClientProvider>,
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Open image photo.png' }))
  expect(await screen.findByTestId('image-viewer')).toBeTruthy()
}

it('browser Back closes the viewer and stays in the thread', async () => {
  await open()
  const steps: number[] = []
  const go = history.go.bind(history)
  vi.spyOn(history, 'go').mockImplementation((d) => {
    steps.push(d ?? 0)
    go(d)
  })
  history.back()
  await waitFor(() => expect(screen.queryByTestId('image-viewer')).toBeNull())
  await settle()
  expect(location.pathname).toBe('/t/general')
  expect(screen.queryByText('Home')).toBeNull()
  expect(steps).toEqual([])
  expect(screen.getByText('Photo')).toBeTruthy()
})

it('the Close button steps back once and stays in the thread', async () => {
  await open()
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  await waitFor(() => expect(screen.queryByTestId('image-viewer')).toBeNull())
  await settle()
  expect(location.pathname).toBe('/t/general')
  expect(screen.getByText('Photo')).toBeTruthy()
})
