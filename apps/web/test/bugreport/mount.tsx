// Opens the bug reporter on the thread `general` (seven messages) against the fake client, with a plain 100 x 60 picture. Not a
// test itself. Each test file mocks `exportPicture` itself (jsdom has no canvas).
import { act, screen } from '@testing-library/react'
import { BugReporter } from '../../src/features/bugreport/BugReporter.tsx'
import { useBugReport } from '../../src/features/bugreport/store.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

export type Client = ReturnType<typeof setup>

export function mount(opts: { onCard?: boolean } = {}): Client {
  const client = setup()
  client.store.setState((s) => ({
    ...s,
    ...(opts.onCard ? { cards: [{ id: 'c1', thread_id: 'general' } as never] } : {}),
    messages: {
      ...s.messages,
      general: Array.from({ length: 7 }, (_, i) => ({
        id: `m_${String(i).padStart(26, '0')}`,
        thread_id: 'general',
        author: i % 2 ? 'agent' : 'owner',
        kind: 'text',
        text: `message ${i}`,
        format: 'plain',
        attachments: [],
        via: 'app',
        created_at: '2026-11-10T04:00:00.000Z',
      })) as never,
    },
  }))
  if (opts.onCard) renderWith(<BugReporter />, client, '/card/c1', '/card/:id')
  else renderWith(<BugReporter />, client, '/t/general', '/t/:thread')
  act(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 100
    canvas.height = 60
    useBugReport.setState({
      open: true,
      capture: { canvas, ok: true },
      takenAt: new Date(),
      returnTo: null,
    })
  })
  return client
}

export const dialog = () => screen.getByRole('dialog', { name: 'Report a bug' })
