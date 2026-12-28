import { act, fireEvent, render, renderHook } from '@testing-library/react'
import { createRef, useState } from 'react'
import { expect, it, vi } from 'vitest'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { quoteBlock } from '../../src/features/composer/terminalQuote.ts'
import { useComposerAttachments } from '../../src/features/composer/useComposerAttachments.ts'
import { documentQuote } from '../../src/features/threads/documentQuote.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { setup } from '../cards/helpers.tsx'

it('locates a repeated passage and puts a long paste back into the draft', () => {
  const doc = document.createElement('pre')
  doc.dataset.askDocument = 'Plan.txt'
  doc.textContent = 'green\ngreen'
  const range = document.createRange()
  range.setStart(doc.firstChild as Text, 6)
  range.setEnd(doc.firstChild as Text, 11)
  const quote = documentQuote(doc, range)
  expect(quote && quoteBlock(quote)).toBe('Document, Plan.txt · line 2:\n```\ngreen\n```')
  const client = setup()
  const storage = createMemoryStorage()
  const taRef = createRef<HTMLTextAreaElement>()
  const opts = { client, storage, threadId: 'general', taRef, setError: vi.fn(), holdKey: () => false }
  const { result } = renderHook(() => {
    const [text, setText] = useState('Why?')
    return { text, ...useComposerAttachments({ ...opts, text, setText }) }
  })
  render(<textarea ref={taRef} defaultValue="Why?" onPaste={result.current.onPaste} />)
  const box = taRef.current as HTMLTextAreaElement
  const words = 'x'.repeat(32_001)
  box.setSelectionRange(4, 4)
  fireEvent.paste(box, { clipboardData: { files: [], getData: () => words } })
  expect(box.value).toBe('Why?')
  const chip = useComposerStore.getState().chips.general?.[0]
  if (!chip?.paste) throw new Error('Missing paste')
  expect(chip.fromText).toBe(words)
  act(() => result.current.removeFileChip(chip))
  expect(result.current.text).toBe(`Why?${words}`)
  expect(useComposerStore.getState().chips.general).toHaveLength(0)
})
