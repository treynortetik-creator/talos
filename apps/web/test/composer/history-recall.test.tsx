// @vitest-environment jsdom
// Up and Down in the box walk the owner's own sent prompts of this thread (T3 Code's composer history). Only from an
// empty box or while walking; multi-line text keeps its caret movement; an input-method key and an open `/` list are left alone.

import { Message } from '@talos-app/protocol'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

afterEach(() => cleanup())

let n = 0
function msg(thread: string, i: number, author: 'owner' | 'agent', text: string, via: string = 'app') {
  return Message.parse({
    id: `m_01JBF3V7Q8K2M4N6P8R0S2T${String(i).padStart(3, '0')}`,
    thread_id: thread,
    seq: i,
    author,
    kind: 'text',
    text,
    via,
    created_at: '2026-10-28T15:00:00.000Z',
  })
}
function setup(rows: Array<[number, 'owner' | 'agent', string, string?]>, otherThread = true) {
  const thread = `hist_${++n}`
  const client = createFakeClient()
  client.store.setState((s) => ({
    ...s,
    messages: {
      ...s.messages,
      [thread]: rows.map(([i, a, t, v]) => msg(thread, i, a, t, v)),
      ...(otherThread ? { [`other_${n}`]: [msg(`other_${n}`, 90, 'owner', 'elsewhere')] } : {}),
    },
  }))
  render(
    <ClientProvider client={client}>
      <Composer threadId={thread} />
    </ClientProvider>,
  )
  const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
  box.focus()
  return { box, client, thread }
}

describe('prompt history in the box', () => {
  it('Up from the empty box recalls the newest own prompt, Up again an older one, Down walks back to the empty draft', async () => {
    const { box } = setup([
      [1, 'owner', 'first'],
      [2, 'agent', 'agent words'],
      [3, 'owner', 'second'],
      [4, 'owner', 'shared note', 'share'],
    ])
    await userEvent.keyboard('{ArrowUp}')
    expect(box.value).toBe('second')
    await userEvent.keyboard('{ArrowUp}')
    expect(box.value).toBe('first')
    await userEvent.keyboard('{ArrowUp}')
    expect(box.value).toBe('first')
    await userEvent.keyboard('{ArrowDown}')
    expect(box.value).toBe('second')
    await userEvent.keyboard('{ArrowDown}')
    expect(box.value).toBe('')
  })

  it('leaves a box with typed words alone', async () => {
    const { box } = setup([[1, 'owner', 'old']])
    await userEvent.type(box, 'typed')
    await userEvent.keyboard('{ArrowUp}')
    expect(box.value).toBe('typed')
  })

  it('in a multi-line recalled prompt Up and Down move the caret between lines first', async () => {
    const { box } = setup([
      [1, 'owner', 'older'],
      [2, 'owner', 'line one\nline two'],
    ])
    await userEvent.keyboard('{ArrowUp}')
    expect(box.value).toBe('line one\nline two')
    box.setSelectionRange(box.value.length, box.value.length) // caret on the last line
    const stay = fireEvent.keyDown(box, { key: 'ArrowUp' })
    expect(stay).toBe(true) // not consumed: the browser moves the caret up a line
    expect(box.value).toBe('line one\nline two')
    box.setSelectionRange(2, 2) // first line
    fireEvent.keyDown(box, { key: 'ArrowUp' })
    expect(box.value).toBe('older')
  })
})
