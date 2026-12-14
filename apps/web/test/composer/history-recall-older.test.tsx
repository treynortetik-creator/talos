// @vitest-environment jsdom
// #1534: Up in the empty box recalls the last prompt the owner sent, also when that prompt is not among the rows this
// device holds (a busy General thread keeps only its newest rows; a device that just opened has none): the older rows
// are asked for first. Typed words and a caret that is not on the first line still keep their own Up.
import { Message, type MessageT } from '@talos-app/protocol'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'

afterEach(() => cleanup())

const row = (seq: number, author: 'owner' | 'agent', text: string): MessageT =>
  Message.parse({
    id: `m_01JBF3V7Q8K2M4N6P8R0S2T${String(seq).padStart(3, '0')}`,
    thread_id: 'general',
    seq,
    author,
    kind: 'text',
    text,
    via: 'app',
    created_at: '2026-10-28T15:00:00.000Z',
  })

// What the Mac holds, oldest first; the device starts with only `held` of it (the newest rows).
const BACKLOG = [
  row(1, 'owner', 'my last question'),
  row(2, 'agent', 'answer one'),
  row(3, 'agent', 'answer two'),
  row(4, 'agent', 'answer three'),
  row(5, 'agent', 'answer four'),
]

function setup(held: MessageT[], pageSize = 2) {
  const client = createFakeClient()
  client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: held } }))
  const load = vi.fn(async (_thread: string, before?: number) => {
    const older = BACKLOG.filter((m) => before === undefined || (m.seq as number) < before)
    const page = older.slice(-pageSize)
    client.store.setState((s) => ({
      ...s,
      messages: { ...s.messages, general: [...page, ...(s.messages.general ?? [])] },
    }))
    return { hasMore: older.length > page.length }
  })
  client.loadHistory = load
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <Composer threadId="general" />
      </ClientProvider>
    </StorageProvider>,
  )
  const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
  box.focus()
  return { box, client, load }
}

describe('Up recalls a prompt older than the rows held (#1534)', () => {
  it('asks for older rows until it finds the last prompt, shows it and puts the caret at its end', async () => {
    const { box, load } = setup([BACKLOG[3] as MessageT, BACKLOG[4] as MessageT])
    await userEvent.keyboard('{ArrowUp}')
    await waitFor(() => expect(box.value).toBe('my last question'))
    expect(box.selectionStart).toBe('my last question'.length)
    expect(box.selectionEnd).toBe('my last question'.length)
    expect(load).toHaveBeenCalledTimes(2) // the first page held no prompt of the owner
  })

  it('a device that holds no rows at all recalls it too', async () => {
    const { box } = setup([])
    await userEvent.keyboard('{ArrowUp}')
    await waitFor(() => expect(box.value).not.toBe(''))
    expect(box.value).toBe('my last question')
  })

  it('a thread where the owner never wrote leaves the box empty and stops asking', async () => {
    const { box, load } = setup([BACKLOG[4] as MessageT])
    // the Mac's backlog has no owner row
    load.mockImplementation(async () => ({ hasMore: false }))
    await userEvent.keyboard('{ArrowUp}')
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1))
    await new Promise((r) => setTimeout(r, 30))
    expect(box.value).toBe('')
  })

  it('words typed while the older rows load are not replaced', async () => {
    const { box, load } = setup([BACKLOG[4] as MessageT])
    let release: () => void = () => {}
    const gate = new Promise<void>((res) => {
      release = res
    })
    const inner = load.getMockImplementation() as (t: string, b?: number) => Promise<{ hasMore: boolean }>
    load.mockImplementation(async (t, b) => {
      await gate
      return inner(t, b)
    })
    await userEvent.keyboard('{ArrowUp}')
    await userEvent.keyboard('typed meanwhile')
    release()
    await new Promise((r) => setTimeout(r, 50))
    expect(box.value).toBe('typed meanwhile')
  })
})

describe('guards: Up keeps its own meaning', () => {
  it('with words in the box nothing is asked for and nothing changes', async () => {
    const { box, load } = setup([BACKLOG[4] as MessageT])
    await userEvent.type(box, 'draft words')
    await userEvent.keyboard('{ArrowUp}')
    expect(box.value).toBe('draft words')
    expect(load).not.toHaveBeenCalled()
  })

  it('a prompt already held is recalled at once, with no request for older rows', async () => {
    const { box, load } = setup([BACKLOG[0] as MessageT, BACKLOG[4] as MessageT])
    await userEvent.keyboard('{ArrowUp}')
    expect(box.value).toBe('my last question')
    expect(load).not.toHaveBeenCalled()
  })

  it('with the caret below the first line of a recalled prompt, Up is left to the browser', async () => {
    const two = row(1, 'owner', 'line one\nline two')
    const { box } = setup([two])
    await userEvent.keyboard('{ArrowUp}')
    expect(box.value).toBe('line one\nline two')
    box.setSelectionRange(box.value.length, box.value.length)
    const { fireEvent } = await import('@testing-library/react')
    expect(fireEvent.keyDown(box, { key: 'ArrowUp' })).toBe(true) // not consumed
    expect(box.value).toBe('line one\nline two')
  })
})
