// #1749: the Threads row shows the newest message by the thread view's order, not the last one in the store. The app's
// own notice (no seq, an older time) is stored after every numbered row; the row must not read it as the latest message.
import type { MessageT } from '@talos-app/protocol'
import { screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { newestSeq } from '../../src/features/threads/newestMessage.ts'
import { ThreadList } from '../../src/features/threads/ThreadList.tsx'
import { shortAge } from '../../src/lib/format.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

const base = {
  thread_id: 'general',
  kind: 'text' as const,
  format: 'plain' as const,
  attachments: [],
  via: 'app' as const,
}
const notice: MessageT = {
  ...base,
  id: 'm_notice',
  author: 'system',
  text: 'A message failed its security check and was dropped',
  created_at: '2030-01-01T10:00:00.000Z',
}
const reply: MessageT = {
  ...base,
  id: 'm_reply',
  author: 'agent',
  text: 'Here is the newer reply',
  seq: 7,
  created_at: '2030-01-03T10:00:00.000Z',
}

it('the row shows the newer reply, not the older notice stored after it, at phone width', () => {
  Object.defineProperty(window, 'innerWidth', { value: 393, configurable: true })
  const client = setup()
  client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: [reply, notice] } }))
  renderWith(<ThreadList />, client, '/threads')
  const row = screen.getByTestId('thread-row-general')
  expect(row.textContent).toContain('Here is the newer reply')
  expect(row.textContent).not.toContain('security check')
  expect(row.textContent).toContain(shortAge(reply.created_at))
})

it('newestSeq is the highest seq even when a notice without one is last', () => {
  expect(newestSeq([reply, notice])).toBe(7)
  expect(newestSeq(undefined)).toBe(0)
})
