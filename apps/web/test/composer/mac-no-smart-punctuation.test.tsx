// #1624: macOS turned pasted quotes, dashes and dots curly in the Mac app's message box, which broke commands and tables.
// WebKit makes those swaps itself, and skips a box whose spellcheck is off (Editor::markAllMisspellingsAndBadGrammarInRanges).
// jsdom has no text checker, so this pins the switch WebKit reads; the swap itself only happens on a real Mac.
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import * as shell from '../../src/lib/native/shell.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const messageBox = () => {
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={setup({})}>
        <Composer threadId="general" placeholder="Message" />
      </ClientProvider>
    </StorageProvider>,
  )
  return screen.getByLabelText('Message')
}

describe('#1624 the message box and macOS smart punctuation', () => {
  it('has the text checker off in the Mac app, so pasted quotes, dashes and dots stay as they were', () => {
    vi.spyOn(shell, 'getShell').mockReturnValue({} as shell.Shell)
    expect(messageBox().getAttribute('spellcheck')).toBe('false')
  })

  it('keeps spell check in a browser and on the phone', () => {
    expect(messageBox().hasAttribute('spellcheck')).toBe(false)
  })
})
