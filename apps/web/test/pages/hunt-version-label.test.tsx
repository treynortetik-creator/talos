import type { PageRefT } from '@talos-app/protocol'
import { cleanup, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PageCard } from '../../src/features/pages/PageCard.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

const H = (c: string) => c.repeat(64)
const ID = 'pg_01JBF3V7Q8K2M4N6P8R0S2T4AB'
const v = (c: string, day: number) => ({
  hash: H(c),
  bytes: 10,
  at: `2026-11-${String(day).padStart(2, '0')}T09:00:00.000Z`,
})
const info = (current: string, versions: ReturnType<typeof v>[]) => ({
  id: ID,
  title: 'Rota',
  thread_id: 'trip',
  created_at: '2026-11-01T09:00:00.000Z',
  updated_at: '2026-11-20T09:00:00.000Z',
  current: H(current),
  versions,
  share: null,
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
const show = (body: unknown, ref: PageRefT) => {
  vi.stubGlobal('fetch', async () => Response.json(body))
  renderWith(<PageCard pageRef={ref} threadId="trip" nowMs={Date.parse('2026-11-20T12:00:00Z')} />, setup())
}

describe('page card version label', () => {
  it('after the owner restores version 1, the card does not call it the newest version', async () => {
    show(info('a', [v('c', 3), v('b', 2), v('a', 1)]), { page_id: ID, title: 'Rota', version: H('a') })
    const c = await screen.findByTestId('page-card')
    expect(c.textContent).not.toContain('Version 3')
    expect(c.textContent).not.toContain('Newest version')
  })
  it('a message about the replaced newest version is called older after a revert', async () => {
    show(info('a', [v('c', 3), v('b', 2), v('a', 1)]), { page_id: ID, title: 'Rota', version: H('c') })
    expect(await screen.findByTestId('page-older')).toBeTruthy()
  })
  it('the 12th published version is not labelled Version 10', async () => {
    const kept = '9876543210'.split('').map((ch, i) => v(ch, 20 - i))
    show(info('9', kept), { page_id: ID, title: 'Rota', version: H('9') })
    const c = await screen.findByTestId('page-card')
    expect(c.textContent).not.toContain('Version 10')
  })
})
