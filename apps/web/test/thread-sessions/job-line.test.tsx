import type { WorkersStatusT } from '@talos-app/protocol'
import { act, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { JobLine } from '../../src/features/thread-sessions/JobLine.tsx'
import { makeCard, renderWith, setup } from '../cards/helpers.tsx'

it('shows progress during work unless a permission request is open', async () => {
  const client = setup({ cards: [makeCard()] })
  renderWith(<JobLine threadId="general" />, client)
  const at = new Date().toISOString()
  const status: WorkersStatusT = {
    supported: true,
    supervisor_online: true,
    governor: { state: 'ok' },
    at,
    jobs: [{ id: 'job_123456789012', thread_id: 'general', name: 'Plan', steps: ['A', 'B'], done: 0, waiting: true }],
    threads: [{ thread_id: 'general', state: 'busy', turn_started_at: at }],
  }
  await act(async () => client.emit('workers.status', { status }))
  expect(screen.getByTestId('job-line').textContent).toContain('1 of 2')
  act(() => client.store.setState({ cards: [makeCard({ kind: 'permission' })] }))
  expect(screen.getByTestId('job-line').textContent).toContain('Waiting for you')
  act(() => client.store.setState({ cards: [] }))
  expect(screen.getByTestId('job-line').textContent).toContain('1 of 2')
  await act(async () => client.emit('workers.status', { status: { ...status, threads: [] } }))
  expect(screen.getByTestId('job-line').textContent).toContain('Waiting for you')
})
