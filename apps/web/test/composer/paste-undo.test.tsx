// #922: a text paste goes through the browser's editing command so Undo can restore what it replaced.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const mount = () =>
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={setup({})}>
        <Composer threadId="general" placeholder="Message" />
      </ClientProvider>
    </StorageProvider>,
  )

const pasteInto = (ta: HTMLTextAreaElement, text: string) =>
  fireEvent.paste(ta, { clipboardData: { files: [], getData: (t: string) => (t === 'text/plain' ? text : '') } })

describe('#922 paste keeps Undo', () => {
  it('inserts via execCommand insertText, not a silent value write', () => {
    const exec = vi.fn((_c: string, _u?: boolean, v?: string) => {
      const ta = document.activeElement as HTMLTextAreaElement
      ta.setRangeText(v ?? '', ta.selectionStart, ta.selectionEnd, 'end')
      fireEvent.input(ta)
      return true
    })
    Object.defineProperty(document, 'execCommand', { value: exec, configurable: true, writable: true })
    mount()
    const ta = screen.getByLabelText('Message') as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: 'Keep this draft' } })
    ta.focus()
    ta.select()
    pasteInto(ta, 'Meeting notes')
    expect(exec).toHaveBeenCalledWith('insertText', false, 'Meeting notes')
    expect(ta.value).toBe('Meeting notes')
  })

  it('falls back to a direct insert when the command is unavailable', () => {
    Object.defineProperty(document, 'execCommand', { value: () => false, configurable: true, writable: true })
    mount()
    const ta = screen.getByLabelText('Message') as HTMLTextAreaElement
    ta.focus()
    pasteInto(ta, 'abc')
    expect(ta.value).toBe('abc')
  })
})
