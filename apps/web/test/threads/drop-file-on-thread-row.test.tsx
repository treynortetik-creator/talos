// Dropping a file or picture on a thread's row opens that thread with the file in its message box, ready to send.
import { cleanup, createEvent, fireEvent, screen, waitFor } from '@testing-library/react'
import { useMatch } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { usePhonePanel } from '../../src/features/phone/phoneStore.ts'
import { Sidebar } from '../../src/features/threads/Nav.tsx'
import { setSidebarCollapsed } from '../../src/features/threads/sidebarPref.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  setSidebarCollapsed(false)
  usePhonePanel.setState({ open: null })
  useComposerStore.setState({ chips: {}, dropped: {}, dropFocus: {}, notices: {} })
})

const storage = createMemoryStorage()
const file = (name: string, type = 'text/plain') => new File(['x'], name, { type })
const dt = (files: File[], types = ['Files']) => ({ types, files, items: [], dropEffect: 'none' })
const general = () => screen.findByRole('link', { name: /General/ })

/** The open thread's message box, as the thread screen shows it. */
function OpenThread() {
  const id = useMatch('/t/:thread')?.params.thread
  return id ? (
    <StorageProvider storage={storage}>
      <Composer threadId={id} placeholder="Message" />
    </StorageProvider>
  ) : null
}

describe('a file dropped on a thread row', () => {
  it('opens the thread with every file attached and the message box ready', async () => {
    renderWith(
      <>
        <Sidebar />
        <OpenThread />
      </>,
      setup(),
    )
    const row = await general()
    fireEvent.dragEnter(row, { dataTransfer: dt([]) })
    expect(screen.getByTestId('row-drop-general')).toBeTruthy()
    const drop = createEvent.drop(row, { dataTransfer: dt([file('notes.txt'), file('cat.png', 'image/png')]) })
    fireEvent(row, drop)
    expect(drop.defaultPrevented).toBe(true) // else the window opens the file itself
    expect(screen.queryByTestId('row-drop-general')).toBeNull()
    expect(screen.getByTestId('location').textContent).toBe('/t/general')
    await waitFor(() => expect(screen.getAllByTestId('chip')).toHaveLength(2))
    expect(screen.getByText('notes.txt')).toBeTruthy()
    expect(screen.getByText('cat.png')).toBeTruthy()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Message')))
  })

  it('a near miss beside the rows does not make the window open the file', async () => {
    renderWith(<Sidebar />, setup())
    await general()
    const drop = createEvent.drop(document.body, { dataTransfer: dt([file('a.txt')]) })
    fireEvent(document.body, drop)
    expect(drop.defaultPrevented).toBe(true)
    expect(screen.getByTestId('location').textContent).toBe('/')
    // a file picker on screen (Report a problem) still takes a file dropped on it
    const picker = document.body.appendChild(Object.assign(document.createElement('input'), { type: 'file' }))
    const picked = createEvent.drop(picker, { dataTransfer: dt([file('a.png', 'image/png')]) })
    fireEvent(picker, picked)
    picker.remove()
    expect(picked.defaultPrevented).toBe(false)
  })
})
