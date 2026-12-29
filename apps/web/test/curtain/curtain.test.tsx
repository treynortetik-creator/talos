import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CurtainSheet } from '../../src/features/curtain/CurtainSheet.tsx'
import { liveActivity, toolSummary, toRows } from '../../src/features/curtain/logic.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import type { TraceRaw } from '../../src/lib/traceClient.ts'

// "Behind the curtain" rows and the sheet's state (features/curtain/logic.ts): what each kept item reads as, that a result is capped and no
// item shows as raw JSON, how pages merge by seq, and that one bad item or a failed poll never empties what is shown.
describe('logic', () => {
  const at = '2026-10-28T15:00:00.000Z'
  const it_ = (seq: number, o: Record<string, unknown>): TraceRaw => ({ seq, at, kind: String(o.type), ...o })

  describe('rows by type', () => {
    it('never shows an input as JSON: only a known one-line field, and nothing when there is none', () => {
      expect(toolSummary({ file_path: '/home/alex/a.txt', content: 'secret body' })).toBe('/home/alex/a.txt')
      expect(toolSummary({ weird: { deep: 1 } })).toBeUndefined()
      expect(toolSummary('{"command":"ls"}')).toBeUndefined() // a cut input arrives as JSON text: not shown
      const rows = toRows(
        [it_(1, { type: 'tool', status: 'running', toolUseId: 'a', toolName: 'X', input: { weird: { deep: 1 } } })],
        [],
      )
      expect(JSON.stringify(rows)).not.toContain('deep')
    })

    it('a type this build does not know is one plain row with none of its fields', () => {
      const rows = toRows([it_(1, { type: 'from_the_future', secret: 'do not show', text: 'nor this' })], [])
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ kind: 'other', label: 'Another step' })
      expect(JSON.stringify(rows)).not.toContain('do not show')
    })
  })

  describe('liveActivity: what the working line says now', () => {
    it('flags waiting while an approval is pending, and never shows the command', () => {
      const items = [
        it_(1, {
          type: 'tool',
          toolUseId: 'a',
          toolName: 'Bash',
          input: { command: `echo ${'y'.repeat(300)}` },
          approval: 'pending',
        }),
      ]
      const a = liveActivity(items, [])
      expect(a?.waiting).toBe(true)
      expect(a?.text).toBe('Using your Mac')
    })
  })
})

// "Behind the curtain" sheet (features/curtain/CurtainSheet.tsx) against the fake bridge's trace: the newest items first, older ones on
// request, a new item or streaming text appearing by polling, and the polling stopping when the sheet closes or the tab is hidden.
describe('sheet', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    // jsdom has no layout: scrolling helpers must exist and matchMedia must answer
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: false,
      media: q,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }))
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
  })

  const mount = (client = createFakeClient(), open = true) => {
    const ui = (o: boolean) => (
      <ClientProvider client={client}>
        <CurtainSheet threadId="general" open={o} onOpenChange={() => {}} />
      </ClientProvider>
    )
    const r = render(ui(open))
    return { client, r, setOpen: (o: boolean) => r.rerender(ui(o)) }
  }
  const settle = async (ms = 0) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })
  }
  const rows = () => screen.queryAllByTestId('curtain-row')

  describe('the curtain sheet', () => {
    it('a poll that comes back with a hole (an item missed while the file rolled) is asked for again, so the item is not skipped', async () => {
      const { client } = mount()
      await settle()
      const before = rows().length
      client.fakeTrace.add({ type: 'assistant_message', status: 'completed', text: 'First of two' })
      client.fakeTrace.add({ type: 'assistant_message', status: 'completed', text: 'Second of two' })
      client.fakeTrace.dropFirstOnce()
      const reads = client.fakeTrace.reads
      await settle(2000)
      expect(screen.getByText('First of two')).toBeTruthy()
      expect(screen.getByText('Second of two')).toBeTruthy()
      expect(rows()).toHaveLength(before + 2)
      expect(client.fakeTrace.reads - reads).toBe(2) // the poll and its one re-ask
    })
  })
})
