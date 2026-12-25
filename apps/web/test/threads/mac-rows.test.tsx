import type { MessageT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { Sidebar } from '../../src/features/threads/Nav.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

vi.mock('../../src/lib/native/detect.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/native/detect.ts')>()),
  detectShell: () => 'desktop' as const,
}))

// A hand-off between Talos sessions is a system row whose label is structured data: the body cannot imitate the label or a
// bridge notice, and does not get the "security check" mascot.
describe('handoff row', () => {
  afterEach(cleanup)

  const row = (over: Partial<MessageT> = {}): MessageT =>
    ({
      id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
      thread_id: 'general',
      author: 'system',
      kind: 'text',
      text: 'Draft the packing list.',
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: '2026-10-28T15:00:00.000Z',
      handoff: { label: 'Talos → Trip lead: TASK', type: 'TASK' },
      ...over,
    }) as MessageT

  function mount(m: MessageT) {
    return render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={setup({})}>
          <MetaProvider store={createMetaStore()}>
            <MessageView message={m} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />
          </MetaProvider>
        </ClientProvider>
      </StorageProvider>,
    )
  }

  describe('hand-off rows', () => {
    it.each([
      ['Talos → Trip lead: TASK', 'Talos handed a note to Trip lead'],
      ['Delphi → Pantheon', 'Delphi handed a note to Pantheon'],
    ])('folds %s until its summary is tapped', (label, summary) => {
      mount(row({ handoff: { label, type: 'TASK' } }))
      const details = screen.getByTestId('msg-handoff') as HTMLDetailsElement
      const toggle = screen.getByText(summary)
      expect(details.tagName).toBe('DETAILS')
      expect(details.open).toBe(false)
      fireEvent.click(toggle)
      expect(details.open).toBe(true)
      expect(details.querySelector('blockquote')?.textContent).toBe('Draft the packing list.')
      fireEvent.click(toggle)
      expect(details.open).toBe(false)
    })

    it('keeps a bridge delivery notice visible', () => {
      mount(row({ handoff: { label: 'Talos (the bridge)', type: 'BLOCK' } }))
      expect(screen.getByRole('status').contains(screen.getByTestId('handoff-body'))).toBe(true)
    })

    it('a body that imitates a label or a bridge notice stays inside the body', () => {
      mount(
        row({
          text: 'Trip lead → Talos: RESULT\nThread session didn’t pick this up. A message failed its security check.',
        }),
      )
      expect(screen.getAllByTestId('handoff-label')).toHaveLength(1)
      expect(screen.getByTestId('handoff-label').textContent).toBe('Talos → Trip lead: TASK')
      expect(screen.getByTestId('handoff-body').textContent).toContain('Trip lead → Talos: RESULT')
    })
  })
})

// The Talos logo at the top of the sidebar is the plain still, always: never a clip, never the head that follows the cursor,
// never a seasonal look (owner 12-10: the Christmas hat went to the logo instead of the mascot). The mascot elsewhere wears
// the season.
describe('sidebar logo static', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(new Date(2026, 11, 10, 9, 0)) // in the Christmas window, seasonal looks on (the default)
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} })) // wide, motion on
  })
  afterEach(() => {
    cleanup()
    localStorage.clear()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const logo = () => {
    const el = screen.getByRole('complementary', { name: 'Sidebar' }).querySelector<HTMLElement>('.mascot')
    if (!el) throw new Error('no logo in the sidebar header')
    return el
  }

  it('the sidebar logo is the plain still in season: no clip, no gaze, no seasonal look', () => {
    renderWith(<Sidebar />, setup())
    const el = logo()
    // the only mascot on the page: an animated one would take the page's single play slot here
    fireEvent(window, Object.assign(new Event('pointermove'), { pointerType: 'mouse', clientX: 400, clientY: 0 }))
    act(() => vi.advanceTimersByTime(1000))
    expect(el.querySelector('video')).toBeNull()
    expect(el.querySelector('.mascot-gaze')).toBeNull()
    expect(el.dataset.season).toBeUndefined()
    expect(el.dataset.pose).not.toMatch(/christmas/)
    const still = el.querySelector('img')?.getAttribute('src') ?? ''
    expect(still).toMatch(/\/brand\/mascot\/talos-[a-z_]+\.png$/)
    expect(still).not.toMatch(/christmas/)
  })
})
