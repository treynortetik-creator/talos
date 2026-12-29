import { MESSAGE_FILES_FEATURE, messageFilesFit } from '@talos-app/protocol'
import { act, fireEvent, render, renderHook } from '@testing-library/react'
import { createRef, useState } from 'react'
import { expect, it, vi } from 'vitest'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { quoteBlock } from '../../src/features/composer/terminalQuote.ts'
import { useComposerAttachments } from '../../src/features/composer/useComposerAttachments.ts'
import { documentQuote } from '../../src/features/threads/documentQuote.ts'
import { HttpError } from '../../src/lib/http.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { messageFileLimit } from '../../src/lib/waitingFiles.ts'
import { setup } from '../cards/helpers.tsx'

it('locates a repeated passage and checks paste and file limits', async () => {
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
  const features = [MESSAGE_FILES_FEATURE]
  client.store.setState({ relayFeatures: features })
  expect(messageFileLimit(client.store.getState())).toBe(10)
  client.store.setState({ presence: { ...client.store.getState().presence, features } })
  expect(messageFileLimit(client.store.getState())).toBe(30)
  const files = Array.from({ length: 31 }, (_, i) => new File(['a'], `${i}.txt`))
  const large = { kind: 'file', mime: 'text/plain', size: 50 * 1024 * 1024 }
  const upload = vi
    .spyOn(client, 'uploadMedia')
    .mockRejectedValueOnce(new HttpError(429, undefined, { error: 'daily_limit' }))
    .mockRejectedValueOnce(new HttpError(429, undefined, { error: 'rate_limited' }))
    .mockResolvedValue(large as never)
  await act(async () => {
    fireEvent.paste(box, { clipboardData: { files, getData: () => '' } })
  })
  expect(upload).toHaveBeenCalledTimes(30)
  const chips = useComposerStore.getState().chips.general
  expect(chips?.[0]?.state).toBe('error')
  expect(chips?.[0]?.note).toContain('daily upload limit')
  expect(chips?.[1]?.note).toContain('hourly upload limit')
  expect(chips?.[29]?.state).toBe('ready')
  expect(messageFilesFit(Array(11).fill({ kind: 'image', mime: 'image/png', size: 1 }))).toBe(false)
  expect(messageFilesFit(Array(11).fill(large))).toBe(false)
  const refused = (reason: RegExp) => {
    const words = 'a'.repeat(8_001)
    box.value = 'Why?'
    box.setSelectionRange(1, 3)
    fireEvent.paste(box, { clipboardData: { files: [], getData: () => words } })
    expect(box.value).toBe(`W${words}?`)
    expect(opts.setError).toHaveBeenLastCalledWith(expect.stringMatching(reason))
  }
  refused(/Only 30 files/)
  useComposerStore.getState().setChips('general', (all) => all.slice(-10))
  refused(/too large/)
  const size = vi.spyOn(Blob.prototype, 'size', 'get').mockReturnValue(large.size + 1)
  refused(/50 MB/)
  size.mockRestore()
})
