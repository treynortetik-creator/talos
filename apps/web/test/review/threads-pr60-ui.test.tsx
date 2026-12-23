// PR #60 review (jsdom, fake client). REVIEW-FAIL tests are expected to fail on 677cf2b.
import type { ThreadT } from '@talos-app/protocol'
import { screen } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { ThreadList } from '../../src/features/threads/ThreadList.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

beforeEach(() => localStorage.clear())

const mk = (id: string, order: number, kind: ThreadT['kind'] = 'fixed'): ThreadT => ({
  id,
  name: id[0]?.toUpperCase() + id.slice(1),
  kind,
  order,
  notify: 'all',
  archived: false,
  created_at: '2026-10-30T00:00:00.000Z',
})

describe('PR60 review: the order the owner sets is the order the owner sees', () => {
  it('REVIEW-FAIL: an agent thread dragged to the top shows at the top of the phone Threads list', () => {
    const client = setup()
    client.store.setState((s) => ({
      ...s,
      threads: [mk('builds', 0, 'agent'), mk('general', 1), mk('inbox', 2, 'system')],
    }))
    renderWith(<ThreadList />, client, '/threads')
    const rows = screen.getAllByTestId(/^thread-row-/).map((r) => r.getAttribute('data-testid'))
    expect(rows[0]).toBe('thread-row-builds')
  })
})
