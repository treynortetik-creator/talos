// @vitest-environment jsdom
// Read receipts while the idle scene covers a thread: none are sent behind it (through Timeline's mark(), the one place that
// sends them), a reply that arrives meanwhile stays unread, and once the thread is uncovered and painted the normal check runs
// again and reads it. A thread left behind drops its pending check.
import { screen, waitFor } from '@testing-library/react'
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setCovered } from '../../src/features/look/idle/cover.ts'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

const msg = (id: string, seq: number, thread = 'general') => ({
  id,
  thread_id: thread,
  author: 'agent' as const,
  kind: 'text' as const,
  text: `text of ${id}`,
  format: 'plain' as const,
  attachments: [],
  via: 'app' as const,
  seq,
  created_at: '2026-10-31T12:00:00.000Z',
})

afterEach(() => setCovered(null))

/** Two animation frames: what the receipt re-check waits for after the layer has gone. */
const painted = () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))

describe('read receipts under the idle scene', () => {
  it('sends none while the thread is covered, and reads the whole thread once it is uncovered and painted', async () => {
    const client = setup()
    client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: [msg('m1', 10)] }, lastSeq: 10 }))
    const mark = vi.spyOn(client, 'markThreadRead')
    setCovered('general') // flagged before the layer shows, so before the thread even renders
    renderWith(<ThreadScreen />, client, '/t/general', '/t/:thread')
    await screen.findByText('text of m1')
    await painted()
    expect(mark).not.toHaveBeenCalled()
    // a reply lands behind the scene: still not read
    act(() => {
      client.store.setState((s) => ({
        ...s,
        messages: { ...s.messages, general: [msg('m1', 10), msg('m2', 11)] },
        lastSeq: 11,
      }))
    })
    await screen.findByText('text of m2')
    await painted()
    expect(mark).not.toHaveBeenCalled()
    // the scene goes: after the thread has painted, the normal check runs and reads up to the newest
    act(() => setCovered(null))
    expect(mark).not.toHaveBeenCalled() // not in the same tick: after a paint
    await waitFor(() => expect(mark).toHaveBeenCalled())
    expect(mark.mock.calls.at(-1)).toEqual(['general', 11])
  })
})
