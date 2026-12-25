import { MAIN_TRACE_FEATURE, newUlid, THREAD_TRACE_PAGE_FEATURE } from '@talos-app/protocol'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CurtainSheet } from '../../src/features/curtain/CurtainSheet.tsx'
import { liveActivity, RESULT_SHOW_CHARS, toolSummary, toRows } from '../../src/features/curtain/logic.ts'
import { ThreadSettings } from '../../src/features/threads/ThreadSettings.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'
import { createSocketTrace } from '../../src/lib/socketTrace.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import type { TraceRaw } from '../../src/lib/traceClient.ts'

// "Behind the curtain" rows and the sheet's state (features/curtain/logic.ts): what each kept item reads as, that a result is capped and no
// item shows as raw JSON, how pages merge by seq, and that one bad item or a failed poll never empties what is shown.
describe('logic', () => {
  const at = '2026-10-28T15:00:00.000Z'
  const it_ = (seq: number, o: Record<string, unknown>): TraceRaw => ({ seq, at, kind: String(o.type), ...o })

  describe('rows by type', () => {
    it('lists a message, a tool call with its ask, its capped result, an error, a boundary and an interrupted message', () => {
      const items = [
        it_(1, { type: 'user_message', status: 'completed', text: 'hello' }),
        it_(2, { type: 'assistant_message', status: 'completed', text: 'hi' }),
        it_(3, {
          type: 'tool',
          status: 'running',
          toolUseId: 'a',
          toolName: 'Bash',
          input: { command: 'ls /home/alex' },
          approval: 'pending',
        }),
        it_(4, { type: 'approval_request', status: 'completed', toolUseId: 'a', tool: 'Bash', decision: 'accept' }),
        it_(5, {
          type: 'tool',
          status: 'completed',
          toolUseId: 'a',
          toolName: null,
          input: null,
          output: 'x'.repeat(RESULT_SHOW_CHARS + 50),
        }),
        it_(6, { type: 'error', status: 'failed', text: 'boom' }),
        it_(7, { type: 'compact_boundary', status: 'completed' }),
        it_(8, { type: 'assistant_message', status: 'interrupted', text: 'half a sen' }),
      ]
      const rows = toRows(items, [])
      expect(rows.map((r) => r.kind)).toEqual([
        'you',
        'agent',
        'tool',
        'ask',
        'result',
        'error',
        'compact',
        'interrupted',
      ])
      // the call shows where its ask ended (the later line wins over the call's own "pending")
      expect(rows[2]).toMatchObject({
        label: 'Using your Mac',
        details: 'Bash\nls /home/alex',
        chip: { text: 'You allowed it' },
      })
      expect(rows[3]?.chip?.text).toBe('You allowed it')
      expect(rows[4]).toMatchObject({ label: 'Using your Mac', cut: true })
      expect([...(rows[4]?.details ?? '').slice('Bash\n'.length)].length).toBe(RESULT_SHOW_CHARS + 1) // the cap and its ellipsis
      expect(rows[7]).toMatchObject({ chip: { text: 'Interrupted' }, text: 'half a sen' })
    })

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
    it('shows the newest page, oldest first, and a button for the earlier ones; "Load earlier" adds them above', async () => {
      const { client } = mount()
      await settle()
      expect(rows()).toHaveLength(50)
      const top = Number(rows()[0]?.getAttribute('data-seq'))
      expect(Number(rows().at(-1)?.getAttribute('data-seq'))).toBe(client.fakeTrace.items.length)
      await act(async () => {
        screen.getByTestId('curtain-older').click()
      })
      await settle()
      expect(rows().length).toBeGreaterThan(50)
      expect(Number(rows()[0]?.getAttribute('data-seq'))).toBeLessThan(top)
      expect(screen.queryByTestId('curtain-older')).toBeNull() // the 60-item demo is all there
    })

    it('a new item appears within one poll, and streaming text shows as an in-progress row until its message is kept', async () => {
      const { client } = mount()
      await settle()
      const before = rows().length
      client.fakeTrace.add({ type: 'assistant_message', status: 'completed', text: 'Brand new line' })
      await settle(2000)
      expect(rows()).toHaveLength(before + 1)
      expect(screen.getByText('Brand new line')).toBeTruthy()

      client.fakeTrace.stream('Partly written')
      await settle(2000)
      const live = rows().at(-1) as HTMLElement
      expect(live.getAttribute('data-seq')).toBe('live')
      expect(within(live).getByText('Writing')).toBeTruthy()
      expect(within(live).getByText('Partly written')).toBeTruthy()

      client.fakeTrace.stream('Partly written, still streaming')
      await settle(2000)
      expect(rows().at(-1)).toBe(live)

      client.fakeTrace.stream(null)
      client.fakeTrace.add({ type: 'assistant_message', status: 'completed', text: 'Partly written, then done' })
      await settle(2000)
      expect(rows().some((r) => r.getAttribute('data-seq') === 'live')).toBe(false)
      expect(screen.getByText('Partly written, then done')).toBeTruthy()
    })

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

    it('closing the sheet stops the polling for good', async () => {
      const { client, setOpen } = mount()
      await settle()
      await settle(2000)
      const n = client.fakeTrace.reads
      expect(n).toBeGreaterThan(1)
      setOpen(false)
      await settle(20_000)
      expect(client.fakeTrace.reads).toBe(n)
    })

    it('a first load that fails says so with a retry; the retry loads the list', async () => {
      const client = createFakeClient()
      client.fakeTrace.fail()
      mount(client)
      await settle()
      expect(screen.getByTestId('curtain-failed').textContent).toContain('offline')
      await act(async () => {
        screen.getByRole('button', { name: 'Try again' }).click()
      })
      await settle()
      expect(rows().length).toBeGreaterThan(0)
    })
  })
})

// The socket TraceClient (lib/socketTrace.ts): the frame it signs, the paging fields going out only to a bridge that lists them, and an
// answer read tolerantly (an item with no seq is dropped, the page is not).
describe('socket trace', () => {
  const setup = (
    features: string[] | undefined,
    answer: Record<string, unknown> = {},
    relay: string[] | null = [THREAD_TRACE_PAGE_FEATURE],
  ) => {
    const sent: Array<Record<string, unknown>> = []
    const client = createSocketTrace({
      features: () => features,
      relayFeatures: () => relay ?? undefined,
      ask: async (f) => {
        sent.push(f)
        return {
          type: 'thread.trace.response',
          request_id: newUlid(),
          events: [],
          next_seq: 0,
          has_more: false,
          ...answer,
        }
      },
    })
    return { client, sent }
  }

  describe('the socket trace client', () => {
    it('asks for the newest page with before_seq 0 and live, and reads the answer', async () => {
      const { client, sent } = setup([THREAD_TRACE_PAGE_FEATURE], {
        events: [{ seq: 4, at: 'x', kind: 'error', text: 'a' }],
        next_seq: 4,
        prev_seq: 4,
        has_older: true,
        live: [{ seq: 5, at: 'x', kind: 'assistant_message', text: 'so far' }],
      })
      const p = await client.page({ threadId: 'main', beforeSeq: 0, limit: 50, live: true })
      expect(sent[0]).toMatchObject({
        type: 'thread.trace.request',
        thread_id: 'main',
        after_seq: 0,
        limit: 50,
        before_seq: 0,
        live: true,
      })
      expect(p).toMatchObject({ nextSeq: 4, prevSeq: 4, hasOlder: true, hasMore: false })
      expect(p.live).toHaveLength(1)
    })
  })
})

// Which trace a thread's "Behind the curtain" reads (features/curtain/entry.tsx useTraceId): General's Main, or a dedicated SDK thread's own.
describe('trace id', () => {
  beforeEach(() => {
    localStorage.clear()
    Element.prototype.scrollIntoView = vi.fn()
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
    vi.unstubAllGlobals()
  })

  type Opts = { feature?: boolean; listed?: boolean }
  function setup({ feature = true, listed = true }: Opts = {}): FakeClient {
    const client = createFakeClient()
    client.store.setState((s) => ({
      presence: {
        ...s.presence,
        features: [
          ...(s.presence.features ?? []).filter((f) => f !== THREAD_TRACE_PAGE_FEATURE),
          ...(listed ? [THREAD_TRACE_PAGE_FEATURE] : []),
          ...(feature ? [MAIN_TRACE_FEATURE] : []),
        ],
      },
      relayFeatures: [
        ...s.relayFeatures.filter((f) => f !== THREAD_TRACE_PAGE_FEATURE),
        ...(listed ? [THREAD_TRACE_PAGE_FEATURE] : []),
      ],
    }))
    return client
  }
  const mainId = (c: FakeClient) => c.store.getState().config?.default_thread as string
  // a second ordinary thread beside General (the fake Mac has only General and the inbox)
  const otherId = (c: FakeClient) => {
    const general = c.store.getState().threads.find((t) => t.id === mainId(c))
    if (!general) throw new Error('no default thread')
    c.store.setState((s) => ({ threads: [...s.threads, { ...general, id: 'side', name: 'Side' }] }))
    return 'side'
  }
  const patchThread = (c: FakeClient, id: string, patch: Record<string, unknown>) =>
    c.store.setState((s) => ({ threads: s.threads.map((t) => (t.id === id ? { ...t, ...patch } : t)) }))

  const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))))
  const shell = (c: FakeClient, node: ReactNode) =>
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={c}>
          <MemoryRouter>{node}</MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
  const threadOf = (c: FakeClient, id: string) => {
    const t = c.store.getState().threads.find((x) => x.id === id)
    if (!t) throw new Error('no thread')
    return t
  }
  const openMenu = async () => {
    await act(async () => screen.getByTestId('thread-settings-trigger').click())
  }

  describe('Behind the curtain in the thread menu', () => {
    it("General: the sheet names the agent and shows the bridge's redacted text as it came", async () => {
      const c = setup()
      vi.spyOn(c.trace, 'page').mockResolvedValue({
        items: [{ seq: 1, at: '2026-01-02T03:04:05.000Z', kind: 'assistant_message', text: 'token [redacted] in use' }],
        nextSeq: 1,
        hasMore: false,
        prevSeq: 1,
        hasOlder: false,
        live: [],
      })
      shell(c, <ThreadSettings thread={threadOf(c, mainId(c))} />)
      await openMenu()
      await act(async () => screen.getByTestId('thread-menu-curtain').click())
      await settle()
      expect(screen.getByText('What Talos did, step by step, in every thread it answers.')).toBeTruthy()
      expect(screen.getByTestId('curtain-list').textContent).toContain('token [redacted] in use')
    })
    it('a dedicated SDK thread: the item asks for its own id', async () => {
      const c = setup()
      const id = otherId(c)
      patchThread(c, id, { session: 'dedicated', runtime: 'sdk' })
      const page = vi.spyOn(c.trace, 'page')
      shell(c, <ThreadSettings thread={threadOf(c, id)} />)
      await openMenu()
      await act(async () => screen.getByTestId('thread-menu-curtain').click())
      await settle()
      expect(page).toHaveBeenCalledWith(expect.objectContaining({ threadId: id }))
      expect(page).not.toHaveBeenCalledWith(expect.objectContaining({ threadId: 'main' }))
    })
  })
})
