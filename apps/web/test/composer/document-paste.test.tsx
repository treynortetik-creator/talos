import { act, fireEvent, render, renderHook } from '@testing-library/react'
import { createRef, useState } from 'react'
import { expect, it, vi } from 'vitest'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { quoteBlock } from '../../src/features/composer/terminalQuote.ts'
import { useComposerAttachments } from '../../src/features/composer/useComposerAttachments.ts'
import { documentQuote } from '../../src/features/threads/documentQuote.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { setup } from '../cards/helpers.tsx'

it('locates the selected occurrence of a repeated passage', async () => {
  const doc = document.createElement('pre')
  doc.dataset.askDocument = 'Plan.txt'
  doc.textContent = 'green\ngreen'
  const range = document.createRange()
  range.setStart(doc.firstChild as Text, 6)
  range.setEnd(doc.firstChild as Text, 11)
  const quote = documentQuote(doc, range)
  expect(quote && quoteBlock(quote)).toBe('Document, Plan.txt · line 2:\n```\ngreen\n```')
})

it('keeps oversized paste available after removal or refusal', () => {
  const client = setup()
  const storage = createMemoryStorage()
  const taRef = createRef<HTMLTextAreaElement>()
  const opts = { client, storage, threadId: 'general', taRef, setError: vi.fn(), holdKey: () => false }
  const { result } = renderHook(() => {
    const [text, setText] = useState('Why?')
    return { text, setText, ...useComposerAttachments({ ...opts, text, setText }) }
  })
  render(<textarea ref={taRef} defaultValue="Why?" onPaste={result.current.onPaste} />)
  const box = taRef.current as HTMLTextAreaElement
  for (const size of [8_001, 32_001]) {
    act(() => result.current.setText('Why?'))
    const words = 'x'.repeat(size)
    box.setSelectionRange(4, 4)
    fireEvent.paste(box, { clipboardData: { files: [], getData: () => words } })
    expect(box.value).toBe('Why?')
    const chip = useComposerStore.getState().chips.general?.[0]
    if (!chip?.paste) throw new Error('Missing paste')
    expect(result.current.canRestore(chip)).toBe(size === 8_001)
    expect(chip.fromText).toBe(words)
    act(() => result.current.removeFileChip(chip))
    expect(result.current.text).toBe(`Why?${words}`)
    expect(useComposerStore.getState().chips.general).toHaveLength(0)
  }
  const large = { kind: 'file', mime: 'text/plain', size: 50 * 1024 * 1024 }
  const refused = (reason: RegExp) => {
    const words = 'a'.repeat(8_001)
    box.value = 'Why?'
    box.setSelectionRange(1, 3)
    fireEvent.paste(box, { clipboardData: { files: [], getData: () => words } })
    expect(box.value).toBe(`W${words}?`)
    expect(opts.setError).toHaveBeenLastCalledWith(expect.stringMatching(reason))
  }
  const size = vi.spyOn(Blob.prototype, 'size', 'get').mockReturnValue(large.size + 1)
  refused(/50 MB/)
  size.mockRestore()
})
