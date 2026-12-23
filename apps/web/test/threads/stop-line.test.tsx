// Option B (owner, 2026-11-20): Stop is a pill on a working line under the newest message, not a button in the message box.
import type { AttachmentRefT, MessageT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { offerStopped, StoppedStrip } from '../../src/features/threads/StoppedStrip.tsx'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { resetAnnouncerForTests } from '../../src/lib/announce.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

const announcerSays = () =>
  Array.from(document.querySelectorAll('#talos-announcer [aria-live="polite"]'), (r) => r.textContent).filter(Boolean)

afterEach(() => {
  cleanup()
  resetAnnouncerForTests()
  vi.useRealTimers()
})
for (const k of ['hasPointerCapture', 'setPointerCapture', 'releasePointerCapture'] as const)
  (Element.prototype as unknown as Record<string, unknown>)[k] ??= () => false

let n = 0
const att: AttachmentRefT = {
  id: 'a_1',
  kind: 'image',
  mime: 'image/png',
  name: 'a.png',
  size: 3,
} as unknown as AttachmentRefT
const msg = (author: MessageT['author'], text: string, over: Partial<MessageT> = {}): MessageT =>
  ({
    id: `m_stop_${++n}`,
    thread_id: 'general',
    author,
    kind: 'text',
    text,
    format: 'plain',
    attachments: [],
    via: 'app',
    seq: 100 + n,
    created_at: new Date().toISOString(),
    ...over,
  }) as MessageT
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const setMessages = (c: FakeClient, list: MessageT[]) =>
  c.store.setState((s) => ({ ...s, messages: { ...s.messages, general: list } }))
const working = (c: FakeClient) =>
  c.store.setState((s) => ({
    ...s,
    statuses: { general: { thread_id: 'general', state: 'working', since: new Date().toISOString() } },
  }))
const open = (c: FakeClient) => renderWith(<ThreadScreen />, c, '/t/general', '/t/:thread')
const sentMessages = (c: FakeClient) => c.sent.filter((f) => f.type === 'message')

describe('the working line (screen)', () => {
  it('offers the pill for SDK Main too, which reports itself from hooks and not from the mod (#1544)', async () => {
    const c = setup({ mod: 'absent' })
    working(c)
    open(c)
    act(() =>
      c.emit('session.state', {
        state: {
          session_id: 'main-1',
          scope: 'main',
          source: 'hooks',
          capabilities: ['stop'],
          busy: true,
          turn_id: 'sdk_turn',
          rate_limits: [],
          surfaces: [],
          at: new Date().toISOString(),
        },
      }),
    )
    await userEvent.click(await screen.findByRole('button', { name: 'Stop your agent' }))
    await waitFor(() => expect(c.sent.filter((f) => f.type === 'session.control')).toHaveLength(1))
    expect(c.sent.filter((f) => f.type === 'session.control')[0]).toMatchObject({ action: 'stop', turn_id: 'sdk_turn' })
  })

  it('stops once on a tap', async () => {
    const c = setup()
    working(c)
    open(c)
    act(() => c.session.patch({ busy: true, turn_id: 'turn_1' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Stop your agent' }))
    await waitFor(() => expect(c.session.controls.filter((x) => x.action === 'stop')).toHaveLength(1))
    expect(c.session.controls.at(-1)).toMatchObject({ thread_id: 'general', action: 'stop', turn_id: 'turn_1' })
  })

  it('a refused stop says why, above the message box (not in the line), and shows no Stopped strip', async () => {
    const c = setup()
    working(c)
    open(c)
    act(() => c.session.patch({ busy: true, turn_id: 'turn_1' }))
    c.session.failNext('turn_mismatch', 'That turn already ended.')
    await userEvent.click(await screen.findByRole('button', { name: 'Stop your agent' }))
    const err = await screen.findByTestId('stop-line-error')
    expect(err.textContent).toMatch(/already ended/i)
    expect(err.className).toMatch(/text-danger/)
    expect(err.getAttribute('role')).toBe('alert')
    expect(screen.getByTestId('composer').contains(err)).toBe(false)
    expect(screen.getByTestId('stop-line').contains(err)).toBe(false)
    expect(screen.getByTestId('composer').compareDocumentPosition(err) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy()
    expect(screen.queryByTestId('stopped-strip')).toBeNull()
  })

  it('an ok stop shows the Stopped strip above the box', async () => {
    const c = setup()
    setMessages(c, [msg('agent', 'on it'), msg('owner', 'please do it')])
    working(c)
    open(c)
    act(() => c.session.patch({ busy: true, turn_id: 'turn_1' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Stop your agent' }))
    const strip = await screen.findByTestId('stopped-strip')
    // no live role of its own (it appears already filled, which a screen reader skips): the announcer says it
    expect(strip.getAttribute('role')).toBeNull()
    await waitFor(() => expect(announcerSays()).toEqual(['Stopped Talos. Undo is available']))
    expect(strip.textContent).toContain('Stopped Talos. Your message is kept.')
    expect(within(strip).getByRole('button', { name: 'Undo' })).toBeTruthy()
  })
})

// The Mac's own words for a stop. The bridge needs Bun, so they are pinned to its source instead of imported.
const NOTHING_RAN = 'Nothing was running, so nothing was stopped.'
const TASKS_GO_ON = 'Background tasks still running · tap Stop again to stop them'

describe('Stop after the answer is out (#2486)', () => {
  // The answer is in the thread and a long command still runs: Stop ends the command, the agent stays up.
  const answeredRows = () => [msg('owner', 'run the long one'), msg('agent', 'Still working on it')]
  const sdkMain = (c: FakeClient) =>
    c.emit('session.state', {
      state: {
        session_id: 'main-1',
        scope: 'main',
        source: 'hooks',
        capabilities: ['stop'],
        busy: true,
        turn_id: 'sdk_turn',
        turn_thread_id: 'general',
        rate_limits: [],
        surfaces: [],
        at: new Date().toISOString(),
      },
    })
  const answerStop = (c: FakeClient, text: string) => {
    const id = c.sent.find((f) => f.type === 'session.control')?.control_id
    c.emit('session.control.result', { control_id: id as string, ok: true, text, at: new Date().toISOString() })
  }

  for (const [where, name] of [
    ['the working line', 'Stop your agent'],
    ['the message box', 'Stop'],
  ] as const)
    it.each([
      ['Stopped.', 'Stopped what was still running.'],
      [TASKS_GO_ON, 'Stopped this turn. Background tasks are still running.'],
      ['Stopping.', 'Stopped what was still running.'],
      [NOTHING_RAN, 'Nothing was running, so nothing was stopped.'],
    ])(`${where}: the Mac answers "%s", the strip says "%s"`, async (answer, words) => {
      const c = setup({ mod: 'absent' })
      c.session.mute(true) // the test answers as the Mac
      setMessages(c, answeredRows())
      working(c)
      open(c)
      act(() => sdkMain(c))
      await userEvent.click(await screen.findByRole('button', { name }))
      await waitFor(() => expect(c.sent.filter((f) => f.type === 'session.control')).toHaveLength(1))
      act(() => answerStop(c, answer))
      const strip = await screen.findByTestId('stopped-strip')
      expect(strip.textContent).toBe(words)
      await waitFor(() => expect(announcerSays()).toEqual([words.replace(/\.$/, '')]))
    })

  const shown = (rows: MessageT[], answer?: string) => {
    const c = setup()
    setMessages(c, rows)
    render(
      <ClientProvider client={c}>
        <MemoryRouter>
          <StoppedStrip threadId="general" />
        </MemoryRouter>
      </ClientProvider>,
    )
    act(() => offerStopped(c, 'general', answer === undefined ? {} : { answer }))
    return screen.getByTestId('stopped-strip').textContent
  }
  // The turn had already ended. Its message was not cut off, so Undo would only send it a second time.
  it.each<[string, () => MessageT[]]>([
    ['the answer is out', answeredRows],
    ['the answer has not reached the app yet', () => [msg('owner', 'run the long one')]],
    ['a newer owner message waits', () => [...answeredRows(), msg('owner', 'and this')]],
    ['the thread is empty', () => []],
  ])('nothing was stopped (%s): the strip says so and offers no Undo', async (_when, rows) => {
    expect(shown(rows(), NOTHING_RAN)).toBe('Nothing was running, so nothing was stopped.')
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
    await waitFor(() => expect(announcerSays()).toEqual(['Nothing was running, so nothing was stopped']))
  })
})

describe('the Stopped strip', () => {
  const strip = (c: FakeClient) =>
    render(
      <ClientProvider client={c}>
        <MemoryRouter>
          <Routes>
            <Route
              path="*"
              element={
                <>
                  <StoppedStrip threadId="general" />
                  <textarea aria-label="Message" className="composer-box" />
                </>
              }
            />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
  const mine = () => [msg('agent', 'on it'), msg('owner', 'the last one', { attachments: [att], reply_to: 'm_prev' })]

  it('Undo sends the last owner message again with its attachments and reply_to, once', async () => {
    const c = setup()
    setMessages(c, mine())
    strip(c)
    act(() => offerStopped(c, 'general'))
    const undo = screen.getByRole('button', { name: 'Undo' })
    fireEvent.click(undo)
    fireEvent.click(undo)
    await waitFor(() => expect(sentMessages(c)).toHaveLength(1))
    await new Promise((r) => setTimeout(r, 50))
    expect(sentMessages(c)).toHaveLength(1)
    expect(sentMessages(c)[0]).toMatchObject({
      thread_id: 'general',
      text: 'the last one',
      attachments: [att],
      reply_to: 'm_prev',
    })
    expect(screen.queryByTestId('stopped-strip')).toBeNull()
  })

  it.each([
    ['sent', 'Message sent again'],
    ['queued', "Saved. It sends when you're back online."],
    ['held_unpinned', 'Saved. It sends once this device is approved.'],
  ] as const)('Undo says what happened to the resend: %s', async (state, words) => {
    const c = setup()
    setMessages(c, mine())
    vi.spyOn(c, 'sendMessage').mockResolvedValue({ clientMsgId: 'm_again', state })
    strip(c)
    act(() => offerStopped(c, 'general'))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(announcerSays()).toContain(words))
    expect(announcerSays().filter((w) => w !== words && w.startsWith('Message sent'))).toEqual([])
  })

  it('two taps before the re-render send once (the guard, not the unmount)', async () => {
    const c = setup()
    setMessages(c, mine())
    const spy = vi.spyOn(c, 'sendMessage').mockImplementation(() => new Promise(() => {}))
    strip(c)
    act(() => offerStopped(c, 'general'))
    const undo = screen.getByRole('button', { name: 'Undo' })
    act(() => {
      fireEvent.click(undo)
      fireEvent.click(undo)
    })
    expect(spy).toHaveBeenCalledTimes(1)
  })

  const noUndo: Array<[string, (c: FakeClient) => void]> = [
    [
      'the owner message is 3 minutes old',
      (c) => setMessages(c, [msg('agent', 'a'), msg('owner', 'old', { created_at: ago(180_000) })]),
    ],
    [
      'two owner messages came since the last agent row',
      (c) => setMessages(c, [msg('agent', 'a'), msg('owner', 'one'), msg('owner', 'two')]),
    ],
    ['it is a Run', (c) => setMessages(c, [msg('agent', 'a'), msg('owner', 'Run exactly this:\n\n```sh\nls\n```')])],
  ]
  for (const [why, setup_] of noUndo)
    it(`no Undo, and no "Your message is kept", when ${why}`, () => {
      const c = setup()
      setup_(c)
      strip(c)
      act(() => offerStopped(c, 'general'))
      const el = screen.getByTestId('stopped-strip')
      expect(el.textContent).toBe('Stopped Talos.')
      expect(el.textContent).not.toContain('Your message is kept')
      expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
    })

  it('a resend that throws keeps the strip with an alert and no Undo', async () => {
    const c = setup()
    setMessages(c, mine())
    vi.spyOn(c, 'sendMessage').mockRejectedValue(new Error('offline'))
    strip(c)
    act(() => offerStopped(c, 'general'))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain("Couldn't send it again. Your message is still in the thread.")
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
    expect(screen.getByTestId('stopped-strip')).toBeTruthy()
  })
})
