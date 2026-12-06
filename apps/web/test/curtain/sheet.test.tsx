// @vitest-environment jsdom
// "Behind the curtain" sheet (features/curtain/CurtainSheet.tsx) against the fake bridge's trace: the newest items first, older ones on
// request, a new item or streaming text appearing by polling, and the polling stopping when the sheet closes or the tab is hidden.
import { act, cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CurtainSheet } from '../../src/features/curtain/CurtainSheet.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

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

  it('keeps the same row in place when a poll lands before the older page', async () => {
    const { client } = mount()
    await settle()
    const list = screen.getByTestId('curtain-list')
    const first = rows()[0] as HTMLElement
    Object.defineProperty(first, 'offsetTop', { get: () => rows().indexOf(first) * 10 })
    Object.defineProperty(list, 'scrollHeight', { get: () => rows().length * 10 })
    const page = client.trace.page.bind(client.trace)
    let release = () => {}
    vi.spyOn(client.trace, 'page').mockImplementation(async (args) => {
      if (args.beforeSeq)
        await new Promise<void>((resolve) => {
          release = resolve
        })
      return page(args)
    })
    list.scrollTop = 12
    act(() => list.dispatchEvent(new Event('scroll')))
    client.fakeTrace.stream('new live tail')
    await settle(2000)
    expect(list.scrollTop).toBe(12)
    await act(async () => release())
    expect(list.scrollTop).toBe(12 + first.offsetTop)
  })

  it('shows a retry when trace is unavailable', async () => {
    const client = createFakeClient()
    Object.assign(client, { trace: undefined })
    mount(client)
    await settle()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it('releases Load earlier when trace becomes unavailable', async () => {
    const { client } = mount()
    await settle()
    Object.assign(client, { trace: undefined })
    await act(async () => screen.getByTestId('curtain-older').click())
    expect(screen.getByTestId('curtain-stale').textContent).toContain('unavailable')
    expect((screen.getByTestId('curtain-older') as HTMLButtonElement).disabled).toBe(false)
  })

  it('ignores an earlier retry failure after the latest retry succeeds', async () => {
    const client = createFakeClient()
    client.fakeTrace.fail()
    mount(client)
    await settle()
    let rejectEarlier = () => {}
    vi.spyOn(client.trace, 'page').mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectEarlier = () => reject(new Error('stale retry'))
        }),
    )
    const retry = screen.getByRole('button', { name: 'Try again' })
    await act(async () => {
      retry.click()
      retry.click()
    })
    await act(async () => rejectEarlier())
    expect(screen.queryByText(/stale retry/)).toBeNull()
    expect(rows().length).toBeGreaterThan(0)
  })

  it('shows no raw JSON: a tool is its name and one line, not its input object', async () => {
    mount()
    await settle()
    const text = screen.getByTestId('curtain-list').textContent ?? ''
    expect(text).not.toContain('{"')
    expect(text).toContain('Tool: Read')
    expect(text).toContain('/home/alex/work/notes.txt')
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

  it('a hidden tab stops the polling, and showing it again asks at once', async () => {
    const { client } = mount()
    await settle()
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
    const n = client.fakeTrace.reads
    await settle(10_000)
    expect(client.fakeTrace.reads).toBe(n)
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
    await settle()
    expect(client.fakeTrace.reads).toBe(n + 1)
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

  it('a poll that fails later keeps the list and shows a note, which goes with the next good poll', async () => {
    const { client } = mount()
    await settle()
    const n = rows().length
    client.fakeTrace.fail()
    await settle(2000)
    expect(rows()).toHaveLength(n)
    expect(screen.getByTestId('curtain-stale')).toBeTruthy()
    await settle(2000)
    expect(screen.queryByTestId('curtain-stale')).toBeNull()
  })

  it('is a dialog named Behind the curtain, with a Close button and a focusable scroll region (keyboard reach)', async () => {
    mount()
    await settle()
    expect(screen.getByRole('dialog', { name: 'Behind the curtain' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy()
    expect(screen.getByRole('region', { name: 'Session activity' }).getAttribute('tabindex')).toBe('0')
  })
})
