// SETTINGS-MAP 3.1 / 3.2: every moved setting has one home, saves at once through a signed config.patch, is read-only with the
// Mac offline, and goes back to the saved value when the Mac refuses (audit U11). Real components, the fake client (which
// refuses what the Mac refuses: allowlist, schema, thread-session rules).
import {
  AgentConfig,
  type AgentConfigT,
  checkConfigPatch,
  dedicatedSettings,
  type HealthStatusT,
  THREAD_SESSIONS_FEATURE,
  type ThreadT,
  type WorkersStatusT,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAgentDraft } from '../../src/features/agent-config/draftStore.ts'
import { OfferedModels } from '../../src/features/session/OfferedModels.tsx'
import {
  SETTINGS_GROUPS,
  SettingsScreen,
  useSections,
  WRITES_SYNCED_CONFIG,
} from '../../src/features/settings/SettingsScreen.tsx'
import { NotificationsSection } from '../../src/features/settings/sections.tsx'
import { VoiceSettingsSection } from '../../src/features/spoken-replies/index.tsx'
import { WorkerLimits } from '../../src/features/thread-sessions/ThreadSessionsSection.tsx'
import { ThreadOverviewPage, ThreadOverviewScreen } from '../../src/features/threads/overview/ThreadOverview.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'
import { statusOf } from '../health/status.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
beforeEach(() => {
  resetAgentDraft()
  localStorage.clear()
})

function WhereSearch() {
  return <span data-testid="where">{useLocation().search}</span>
}
function WherePath() {
  const at = useLocation()
  return <span data-testid="where">{at.pathname}</span>
}
function WhereFull() {
  const at = useLocation()
  return <span data-testid="where-full">{`${at.pathname}${at.search}${at.hash}`}</span>
}

const cfg = (c: FakeClient) => c.store.getState().config as AgentConfigT
const patches = (c: FakeClient) =>
  c.sent.filter((f) => f.type === 'config.patch') as unknown as Array<{ patch: Record<string, unknown> }>
const lastPatch = (c: FakeClient) => patches(c).at(-1)?.patch
const trip: ThreadT = {
  id: 'trip',
  name: 'Trip',
  kind: 'fixed',
  order: 2,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
}
function withTrip(client: FakeClient, extra: Record<string, unknown> = {}) {
  const cur = cfg(client)
  const next = AgentConfig.parse({ ...cur, threads: [...cur.threads, trip], ...extra })
  client.store.setState({ config: next, threads: next.threads })
}
function stubStatus(over: Partial<HealthStatusT> = {}) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ...statusOf(), ...over }),
      text: async () => '',
    }),
  )
}

// ---- Quiet window -> Settings -> Notifications ------------------------------------------------------------------------
describe('Message text in browser notifications', () => {
  it('is on by default, says so, and turns off with a signed patch that touches only that field', async () => {
    const client = setup()
    renderWith(<NotificationsSection readOnly={false} />, client)
    const sw = screen.getByRole('switch', { name: 'Show message text in browser notifications' })
    expect(sw.getAttribute('aria-checked')).toBe('true')
    expect(screen.getByText(/On by default/)).toBeTruthy()
    await userEvent.click(sw)
    await waitFor(() => expect(cfg(client).notifications.web_message_text).toBe(false))
    expect(lastPatch(client)).toEqual({ notifications: { web_message_text: false } })
    expect(checkConfigPatch(lastPatch(client) ?? {}).ok).toBe(true)
  })
})

describe('Quiet hours live in Notifications', () => {
  it('shows the time zone it uses and links to where it is changed', () => {
    const client = setup()
    withTrip(client, { timezone: 'Etc/GMT+5' })
    renderWith(<NotificationsSection readOnly={false} />, client)
    const box = screen.getByTestId('quiet-window')
    expect(box.textContent).toMatch(/Etc\/GMT\+5/)
    const link = within(box).getByRole('link', { name: /time zone/i })
    expect(link.getAttribute('href')).toBe('/settings/agent-threads?section=agent')
  })

  it.each(['start', 'end'] as const)('restores the saved %s on leaving an incomplete time', (field) => {
    const client = setup()
    const quiet = { start: '22:00', end: '07:00' }
    withTrip(client, { quiet_window: quiet })
    renderWith(<NotificationsSection readOnly={false} />, client)
    const input = screen.getByLabelText(`Quiet hours ${field}`) as HTMLInputElement
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.blur(input)
    expect(input.value).toBe(quiet[field])
    expect(patches(client)).toHaveLength(0)
  })

  it('follows the saved time after a cleared draft and a refused write', async () => {
    const client = setup()
    withTrip(client, { quiet_window: { start: '22:00', end: '07:00' } })
    const write = Promise.withResolvers<never>()
    const patch = vi.spyOn(client, 'patchConfig').mockReturnValueOnce(write.promise)
    renderWith(<NotificationsSection readOnly={false} />, client)
    const start = screen.getByLabelText('Quiet hours start') as HTMLInputElement
    fireEvent.change(start, { target: { value: '21:00' } })
    fireEvent.blur(start)
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1))
    fireEvent.change(start, { target: { value: '' } })
    fireEvent.blur(start)
    await act(async () => write.reject(new Error('config_conflict')))
    expect(start.value).toBe('22:00')
    expect(screen.getByTestId('notifications-note')).toBeTruthy()
    expect(patch).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('saves the last edit back to the original time (second write refused: %s)', async (refuse) => {
    const client = setup()
    withTrip(client, { quiet_window: { start: '22:00', end: '07:00' } })
    const gate = Promise.withResolvers<void>()
    const save = client.patchConfig.bind(client)
    const patch = vi.spyOn(client, 'patchConfig').mockImplementationOnce(async (p) => {
      await gate.promise
      return save(p)
    })
    if (refuse) patch.mockRejectedValueOnce(new Error('config_conflict'))
    renderWith(<NotificationsSection readOnly={false} />, client)
    const start = screen.getByLabelText('Quiet hours start') as HTMLInputElement
    fireEvent.change(start, { target: { value: '21:00' } })
    fireEvent.blur(start)
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1))
    fireEvent.change(start, { target: { value: '22:00' } })
    fireEvent.keyDown(start, { key: 'Enter' })
    fireEvent.blur(start)
    await act(async () => {
      gate.resolve()
      await patch.mock.results[0]!.value
    })
    expect(patch).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(cfg(client).quiet_window?.start).toBe(refuse ? '21:00' : '22:00'))
    expect(start.value).toBe(cfg(client).quiet_window?.start)
    if (refuse) expect(screen.getByTestId('notifications-note')).toBeTruthy()
  })

  it('keeps a newly synced quiet-hours end when saving only the start', async () => {
    const client = setup()
    withTrip(client, { quiet_window: { start: '22:00', end: '07:00' } })
    renderWith(<NotificationsSection readOnly={false} />, client)
    const start = screen.getByLabelText('Quiet hours start')
    fireEvent.change(start, { target: { value: '21:00' } })
    act(() =>
      client.store.setState((s) => ({
        config: AgentConfig.parse({ ...s.config, quiet_window: { start: '22:00', end: '08:00' } }),
      })),
    )
    fireEvent.blur(start)
    await waitFor(() => expect(cfg(client).quiet_window?.start).toBe('21:00'))
    expect(cfg(client).quiet_window?.end).toBe('08:00')
  })

  it('saves at once with a signed patch that touches only quiet_window', async () => {
    const client = setup()
    renderWith(<NotificationsSection readOnly={false} />, client)
    await userEvent.click(screen.getByRole('switch', { name: 'Quiet hours' }))
    await waitFor(() => expect(cfg(client).quiet_window).toEqual({ start: '22:00', end: '07:00' }))
    expect(lastPatch(client)).toEqual({ quiet_window: { start: '22:00', end: '07:00' } })
    fireEvent.change(screen.getByLabelText('Quiet hours start'), { target: { value: '21:00' } })
    fireEvent.blur(screen.getByLabelText('Quiet hours start'))
    await waitFor(() => expect(cfg(client).quiet_window?.start).toBe('21:00'))
    expect(lastPatch(client)).toEqual({ quiet_window: { start: '21:00', end: '07:00' } })
    await userEvent.click(screen.getByRole('switch', { name: 'Quiet hours' }))
    await waitFor(() => expect(cfg(client).quiet_window).toBeNull())
    expect(lastPatch(client)).toEqual({ quiet_window: null })
    expect(checkConfigPatch(lastPatch(client) ?? {}).ok).toBe(true)
  })

  it('start equal to end sends nothing and says why; a refusal puts the times back', async () => {
    const client = setup()
    client.store.setState((s) =>
      s.config ? { ...s, config: { ...s.config, quiet_window: { start: '22:00', end: '07:00' } } } : s,
    )
    renderWith(<NotificationsSection readOnly={false} />, client)
    fireEvent.change(screen.getByLabelText('Quiet hours end'), { target: { value: '22:00' } })
    fireEvent.blur(screen.getByLabelText('Quiet hours end'))
    expect((await screen.findByRole('alert')).textContent).toMatch(/must differ/)
    expect(client.sent).toHaveLength(0)
    client.failNextPatchWith('config_conflict')
    fireEvent.change(screen.getByLabelText('Quiet hours end'), { target: { value: '06:00' } })
    fireEvent.blur(screen.getByLabelText('Quiet hours end'))
    // one message, under quiet hours: the section's note, in words for the refusal (no second "Not saved" of its own)
    await waitFor(() =>
      expect(screen.getByTestId('notifications-note').textContent).toMatch(/changed these settings at the same time/),
    )
    expect(screen.queryByText(/Not saved/)).toBeNull()
    expect((screen.getByLabelText('Quiet hours end') as HTMLInputElement).value).toBe('07:00')
    expect(cfg(client).quiet_window).toEqual({ start: '22:00', end: '07:00' })
  })

  it('typing a time sends nothing until the box is left, then one patch with the final value (not 01:00, 10:00, 10:03)', async () => {
    const client = setup()
    client.store.setState((s) =>
      s.config ? { ...s, config: { ...s.config, quiet_window: { start: '22:00', end: '07:00' } } } : s,
    )
    renderWith(<NotificationsSection readOnly={false} />, client)
    const end = screen.getByLabelText('Quiet hours end')
    for (const v of ['01:00', '10:00', '10:03', '10:30']) fireEvent.change(end, { target: { value: v } })
    expect(client.sent.filter((f) => f.type === 'config.patch')).toHaveLength(0)
    expect((end as HTMLInputElement).value).toBe('10:30')
    fireEvent.blur(end)
    await waitFor(() => expect(cfg(client).quiet_window).toEqual({ start: '22:00', end: '10:30' }))
    expect(patches(client)).toHaveLength(1)
    expect(lastPatch(client)).toEqual({ quiet_window: { start: '22:00', end: '10:30' } })
  })

  it('Enter saves, and the blur that follows it does not send a second patch', async () => {
    const client = setup()
    client.store.setState((s) =>
      s.config ? { ...s, config: { ...s.config, quiet_window: { start: '22:00', end: '07:00' } } } : s,
    )
    renderWith(<NotificationsSection readOnly={false} />, client)
    const end = screen.getByLabelText('Quiet hours end')
    fireEvent.change(end, { target: { value: '08:15' } })
    fireEvent.keyDown(end, { key: 'Enter' })
    fireEvent.blur(end)
    await waitFor(() => expect(cfg(client).quiet_window?.end).toBe('08:15'))
    expect(patches(client)).toHaveLength(1)
  })

  it('two boxes left in a row save one after the other against a slow Mac, and the last one wins', async () => {
    const client = setup()
    client.store.setState((s) =>
      s.config ? { ...s, config: { ...s.config, quiet_window: { start: '22:00', end: '07:00' } } } : s,
    )
    // a Mac that takes 80 ms and refuses a patch signed against an old revision, like config_conflict
    const real = client.patchConfig.bind(client)
    let running = 0
    let overlap = 0
    client.patchConfig = async (patch) => {
      running++
      overlap = Math.max(overlap, running)
      try {
        await new Promise((r) => setTimeout(r, 80))
        return await real(patch)
      } finally {
        running--
      }
    }
    renderWith(<NotificationsSection readOnly={false} />, client)
    const start = screen.getByLabelText('Quiet hours start')
    const end = screen.getByLabelText('Quiet hours end')
    fireEvent.change(start, { target: { value: '21:00' } })
    fireEvent.blur(start)
    fireEvent.change(end, { target: { value: '06:30' } })
    fireEvent.blur(end)
    await waitFor(() => expect(cfg(client).quiet_window).toEqual({ start: '21:00', end: '06:30' }), { timeout: 3000 })
    expect(overlap).toBe(1)
    expect(patches(client)).toHaveLength(2)
  })

  it('a time typed into the other box while a save runs is kept, and is what gets saved next', async () => {
    const client = setup()
    client.store.setState((s) =>
      s.config ? { ...s, config: { ...s.config, quiet_window: { start: '22:00', end: '07:00' } } } : s,
    )
    const real = client.patchConfig.bind(client)
    client.patchConfig = async (patch) => {
      await new Promise((r) => setTimeout(r, 80))
      return await real(patch)
    }
    renderWith(<NotificationsSection readOnly={false} />, client)
    const start = screen.getByLabelText('Quiet hours start') as HTMLInputElement
    const end = screen.getByLabelText('Quiet hours end') as HTMLInputElement
    fireEvent.change(start, { target: { value: '21:00' } })
    fireEvent.blur(start)
    // the first save is still running: the owner moves to End and types
    fireEvent.change(end, { target: { value: '06:30' } })
    await waitFor(() => expect(cfg(client).quiet_window?.start).toBe('21:00'), { timeout: 3000 })
    expect(end.value).toBe('06:30')
    fireEvent.blur(end)
    await waitFor(() => expect(cfg(client).quiet_window).toEqual({ start: '21:00', end: '06:30' }), { timeout: 3000 })
  })

  it('is read-only with the Mac offline', () => {
    renderWith(<NotificationsSection readOnly />, setup({ macOffline: true }))
    expect(screen.getByRole('switch', { name: 'Quiet hours' }).hasAttribute('disabled')).toBe(true)
  })
})

// ---- Per-thread notifications: summary in Notifications, home in Thread settings ----------------------------------
describe('Per-thread notifications', () => {
  it('Notifications lists each thread with the same words as Thread settings and links to that thread', () => {
    const client = setup()
    withTrip(client, { threads: [...cfg(client).threads, { ...trip, notify: 'needs_you' }] })
    renderWith(<NotificationsSection readOnly={false} />, client)
    const list = screen.getByTestId('notify-summary')
    expect(within(list).queryByRole('combobox')).toBeNull()
    const row = within(list).getByRole('link', { name: /Trip/ })
    expect(row.textContent).toMatch(/Needs you only/)
    expect(row.getAttribute('href')).toBe('/t/trip/overview?settings=1')
    expect(
      within(list)
        .getAllByRole('link')
        .find((a) => /General/.test(a.textContent ?? ''))?.textContent,
    ).toMatch(/All activity/)
  })

  it('following the link opens that thread’s Settings tab once', async () => {
    const client = setup()
    withTrip(client)
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/t/trip/overview?settings=1']}>
          <Routes>
            <Route path="/t/:thread/overview" element={<ThreadOverviewScreen />} />
          </Routes>
          <WhereSearch />
        </MemoryRouter>
      </ClientProvider>,
    )
    expect((await screen.findByRole('tab', { name: 'Settings' })).getAttribute('data-state')).toBe('active')
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('')) // the flag is dropped: Back or refresh won't reopen it
  })

  it('U11: a notification change the Mac refuses does not leave the pill on the new value', async () => {
    const client = setup()
    withTrip(client)
    const t = cfg(client).threads.find((x) => x.id === 'trip') as ThreadT
    renderWith(<ThreadOverviewPage thread={t} tab="settings" />, client)
    const pill = (name: string) => screen.getByRole('button', { name })
    expect(pill('All activity').getAttribute('aria-pressed')).toBe('true')
    client.failNextPatchWith('config_conflict')
    await userEvent.click(pill('Off'))
    await waitFor(() => expect(screen.getByTestId('notify-error')).toBeTruthy())
    expect(pill('Off').getAttribute('aria-pressed')).toBe('false')
    expect(pill('All activity').getAttribute('aria-pressed')).toBe('true')
    expect(cfg(client).threads.find((x) => x.id === 'trip')?.notify).toBe('all')
    await userEvent.click(pill('Needs you only')) // and a good one still goes through
    await waitFor(() => expect(cfg(client).threads.find((x) => x.id === 'trip')?.notify).toBe('needs_you'))
  })
})

// ---- Thread settings: Live-call context, no default checkbox, archive-only, session options ------------
describe('Thread settings', () => {
  const open = (client: FakeClient, id: string) =>
    renderWith(
      <ThreadOverviewPage thread={cfg(client).threads.find((x) => x.id === id) as ThreadT} tab="settings" />,
      client,
    )

  it('has no Live-call context switch on any thread (the live call is archived)', () => {
    const client = setup()
    withTrip(client)
    open(client, 'trip')
    expect(screen.queryByRole('switch', { name: /Live-call context/ })).toBeNull()
    expect(screen.queryByTestId('thread-switches')).toBeNull()
  })

  it('has no Default thread checkbox, and says archiving hides it and deleting an archived thread frees its place (O8)', () => {
    const client = setup()
    withTrip(client)
    open(client, 'trip')
    expect(screen.queryByText('Default thread')).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.getByTestId('archive-only-note').textContent).toMatch(
      /Archiving hides it; delete it once it is archived to free its place/,
    )
  })

  it('nothing in the sheet can change the default thread any more', async () => {
    const client = setup()
    withTrip(client)
    open(client, 'trip')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(patches(client).length).toBe(1))
    expect(Object.keys(lastPatch(client) ?? {})).toEqual(['threads'])
  })
})

describe('Own session: model, effort, folder and idle time', () => {
  function dedicated(client: FakeClient) {
    withTrip(client, {
      dedicated: { enabled: true },
      threads: [...cfg(client).threads, { ...trip, session: 'dedicated' }],
    })
    client.store.setState((s) => ({
      ...s,
      presence: { ...s.presence, features: [...(s.presence.features ?? []), THREAD_SESSIONS_FEATURE] },
    }))
  }
  const status = (): WorkersStatusT => ({
    supported: true,
    supervisor_online: true,
    threads: [{ thread_id: 'trip', state: 'live' }],
    governor: { state: 'ok' },
    at: '2026-10-30T00:00:00.000Z',
  })
  async function mount(client: FakeClient) {
    renderWith(
      <ThreadOverviewPage thread={cfg(client).threads.find((x) => x.id === 'trip') as ThreadT} tab="settings" />,
      client,
    )
    await act(async () => client.emit('workers.status', { status: status() }))
    return screen.findByTestId('own-session-options')
  }
  const opts = (c: FakeClient) => c.store.getState().threads.find((x) => x.id === 'trip')?.session_opts

  it('replaces the old line that pointed at controls which did not exist (M15)', async () => {
    const client = setup()
    dedicated(client)
    const box = await mount(client)
    expect(screen.queryByText(/Model and effort changes apply when this thread's session restarts/)).toBeNull()
    expect(box.textContent).toMatch(/Saving restarts this thread’s agent when it finishes its current reply\./)
  })

  it('model and effort save at once', async () => {
    const client = setup()
    dedicated(client)
    const box = await mount(client)
    await userEvent.selectOptions(within(box).getByLabelText('Model'), 'sonnet')
    await waitFor(() => expect(opts(client)?.model).toBe('sonnet'))
    await userEvent.selectOptions(within(box).getByLabelText('Effort'), 'high')
    await waitFor(() => expect(opts(client)?.effort).toBe('high'))
    await userEvent.selectOptions(within(box).getByLabelText('Effort'), '')
    await waitFor(() => expect(opts(client)?.effort).toBeUndefined())
  })

  it('folder: a relative path is refused here; a folder the Mac refuses is shown in the Mac’s words and put back', async () => {
    const client = setup()
    dedicated(client)
    const box = await mount(client)
    const folder = within(box).getByLabelText('Folder')
    await userEvent.type(folder, 'projects/x{Enter}')
    expect((await within(box).findByRole('alert')).textContent).toMatch(/starts with \//)
    expect(patches(client)).toHaveLength(0)
    await userEvent.clear(folder)
    client.failNextPatchWith('thread_session_refused', 'thread "trip": that folder does not exist on your Mac')
    await userEvent.type(folder, '/Users/example/gone{Enter}')
    expect((await screen.findAllByRole('alert')).map((a) => a.textContent).join(' ')).toMatch(
      /Your Mac said no: thread "trip": that folder does not exist on your Mac/,
    )
    expect(opts(client)?.cwd).toBeUndefined()
    // the box is back on the saved value (the agent folder, empty), not the refused path; and leaving it sends nothing more
    expect((folder as HTMLInputElement).value).toBe('')
    const sentSoFar = patches(client).length
    await userEvent.tab()
    expect(patches(client)).toHaveLength(sentSoFar)
    await userEvent.clear(folder)
    await userEvent.type(folder, '/Users/example/proj{Enter}')
    await waitFor(() => expect(opts(client)?.cwd).toBe('/Users/example/proj'))
    await userEvent.clear(folder)
    await userEvent.tab()
    await waitFor(() => expect(opts(client)?.cwd).toBeUndefined()) // empty = the agent folder
  })

  it('idle time must be 5 to 720 whole minutes', async () => {
    const client = setup()
    dedicated(client)
    const box = await mount(client)
    const idle = within(box).getByLabelText(/Park after idle/)
    await userEvent.clear(idle)
    await userEvent.type(idle, '3{Enter}')
    expect((await within(box).findByRole('alert')).textContent).toMatch(/5 to 720/)
    expect(patches(client)).toHaveLength(0)
    await userEvent.clear(idle)
    await userEvent.type(idle, '45{Enter}')
    await waitFor(() => expect(opts(client)?.idle_park_min).toBe(45))
  })

  it('idle time the Mac refuses goes back to the saved value too', async () => {
    const client = setup()
    dedicated(client)
    const box = await mount(client)
    const idle = within(box).getByLabelText(/Park after idle/) as HTMLInputElement
    const saved = idle.value
    client.failNextPatchWith('thread_session_refused', 'thread "trip": idle time is out of range')
    await userEvent.clear(idle)
    await userEvent.type(idle, '45{Enter}')
    expect((await screen.findAllByRole('alert')).map((a) => a.textContent).join(' ')).toMatch(/Your Mac said no/)
    expect(idle.value).toBe(saved)
    expect(opts(client)?.idle_park_min).not.toBe(45)
  })

  it('the controls are disabled with the Mac offline', async () => {
    const client = setup()
    dedicated(client)
    const box = await mount(client)
    act(() => client.store.setState((s) => ({ ...s, presence: { ...s.presence, bridge_online: false } })))
    expect((within(box).getByLabelText('Model') as HTMLSelectElement).disabled).toBe(true)
    expect((within(box).getByLabelText('Folder') as HTMLInputElement).disabled).toBe(true)
  })
})

// ---- Voice -------------------------------------------------------------------------------------------------------------
describe('Voice section', () => {
  it('Spoken replies: saves at once, says what each choice does, reverts on refusal', async () => {
    const client = setup()
    renderWith(<VoiceSettingsSection readOnly={false} />, client)
    const sel = screen.getByLabelText('Spoken replies') as HTMLSelectElement
    const box = screen.getByTestId('spoken-replies')
    expect(box.textContent).toMatch(/Always still sends text if your Mac has no speech command/)
    expect(box.textContent).toMatch(/Never is overridden by Driving mode/)
    expect(box.textContent).toMatch(/Replies that come with a spoken version always include audio\./)
    await userEvent.selectOptions(sel, 'always')
    await waitFor(() => expect(cfg(client).voice_notes.reply_with_voice).toBe('always'))
    expect(lastPatch(client)).toEqual({ voice_notes: { reply_with_voice: 'always' } })
    client.failNextPatchWith('config_conflict')
    await userEvent.selectOptions(sel, 'never')
    expect((await within(box).findByRole('alert')).textContent).toBeTruthy()
    expect(sel.value).toBe('always')
  })

  it("an old 'when I send a voice note' choice reads as Never, and the list does not offer it (voice notes are off)", () => {
    const client = setup()
    client.store.setState((s) => {
      const c = s.config as AgentConfigT
      return { ...s, config: { ...c, voice_notes: { ...c.voice_notes, reply_with_voice: 'when_voice' } } }
    })
    renderWith(<VoiceSettingsSection readOnly={false} />, client)
    const sel = screen.getByLabelText('Spoken replies') as HTMLSelectElement
    expect(sel.value).toBe('never')
    expect(Array.from(sel.options).map((o) => o.textContent)).toEqual(['Always', 'Never'])
  })

  it('has no live-call voice, microphone mode or personality, and keeps Driving', () => {
    const client = setup()
    renderWith(<VoiceSettingsSection readOnly={false} />, client)
    expect(screen.queryByLabelText('Live-call voice')).toBeNull()
    expect(screen.queryByLabelText('Live-call personality')).toBeNull()
    expect(screen.queryByText('Microphone')).toBeNull()
    expect(screen.queryByText(/Tap to talk/)).toBeNull()
    expect(screen.getByTestId('driving-row')).toBeTruthy()
  })

  it('is read-only with the Mac offline', () => {
    renderWith(<VoiceSettingsSection readOnly />, setup({ macOffline: true }))
    expect((screen.getByLabelText('Spoken replies') as HTMLSelectElement).disabled).toBe(true)
  })
})

// ---- Thread sessions: worker cap and usage limits ----------------------------------------------------------------
describe('Thread sessions limits', () => {
  async function mount(client: FakeClient, readOnly = false) {
    client.store.setState((s) => ({
      ...s,
      presence: { ...s.presence, features: [...(s.presence.features ?? []), THREAD_SESSIONS_FEATURE] },
    }))
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter>
            <WorkerLimits readOnly={readOnly} />
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
    await act(async () =>
      client.emit('workers.status', {
        status: {
          supported: true,
          supervisor_online: true,
          threads: [],
          governor: { state: 'ok' },
          at: '2026-10-30T00:00:00.000Z',
        },
      }),
    )
    return screen.findByTestId('session-limits')
  }

  it('saves the cap and each limit at once, only the touched key', async () => {
    const client = setup()
    const box = await mount(client)
    const cap = within(box).getByLabelText('Agents running at once')
    await userEvent.clear(cap)
    await userEvent.type(cap, '2{Enter}')
    await waitFor(() => expect(cfg(client).dedicated?.max_live).toBe(2))
    expect(lastPatch(client)).toEqual({ dedicated: { max_live: 2 } })
    const wk = within(box).getByLabelText(/weekly usage/)
    await userEvent.clear(wk)
    await userEvent.type(wk, '70{Enter}')
    await waitFor(() => expect(cfg(client).dedicated?.governor?.weekly).toBe(70))
    expect(lastPatch(client)).toEqual({ dedicated: { governor: { weekly: 70 } } })
    await userEvent.click(within(box).getByRole('switch', { name: /Ignore my usage limits/ }))
    await waitFor(() => expect(cfg(client).dedicated?.governor?.off).toBe(true))
  })

  it('out-of-range values never reach the wire and say what is allowed', async () => {
    const client = setup()
    const box = await mount(client)
    const cap = within(box).getByLabelText('Agents running at once')
    for (const bad of ['0', '7', '2.5', '-1']) {
      await userEvent.clear(cap)
      await userEvent.type(cap, `${bad}{Enter}`)
      expect((await within(box).findByTestId('limits-error')).textContent).toMatch(/from 1 to 6/)
    }
    expect(patches(client)).toHaveLength(0)
    const pa = within(box).getByLabelText(/Park every agent/)
    await userEvent.clear(pa)
    await userEvent.type(pa, '101{Enter}')
    expect((await within(box).findByTestId('limits-error')).textContent).toMatch(/from 1 to 100/)
    expect(patches(client)).toHaveLength(0)
  })

  it('a refusal from the Mac shows in its words, and the box is back on the saved number', async () => {
    const client = setup()
    const box = await mount(client)
    const cap = within(box).getByLabelText('Agents running at once') as HTMLInputElement
    client.failNextPatchWith('thread_session_refused', 'those thread session settings are not valid')
    await userEvent.clear(cap)
    await userEvent.type(cap, '4{Enter}')
    expect((await within(box).findByTestId('limits-error')).textContent).toMatch(
      /Your Mac said no: those thread session settings/,
    )
    await waitFor(() => expect(cap.value).toBe('3'))
  })

  it('the inputs are disabled with the Mac offline', async () => {
    const client = setup({ macOffline: true })
    const box = await mount(client, true)
    expect((within(box).getByLabelText('Agents running at once') as HTMLInputElement).disabled).toBe(true)
  })
})

// ---- Offered models -----------------------------------------------------------------------------------------------------
describe('Models offered', () => {
  it('adds and removes at once, from the latest list; refuses junk, duplicates, an empty list and a 13th', async () => {
    const client = setup()
    renderWith(<OfferedModels readOnly={false} />, client)
    const add = screen.getByLabelText('Add a model')
    await userEvent.type(add, 'opus[[1m]{Enter}')
    await waitFor(() => expect(cfg(client).session_models).toContain('opus[1m]'))
    expect(lastPatch(client)).toEqual({ session_models: ['default', 'opus', 'sonnet', 'haiku', 'opus[1m]'] })
    await userEvent.type(add, 'rm -rf{Enter}')
    expect((await screen.findByRole('alert')).textContent).toMatch(/letters, numbers/)
    await userEvent.clear(add)
    await userEvent.type(add, 'opus{Enter}')
    expect((await screen.findByRole('alert')).textContent).toMatch(/already offered/)
    // a second caller changed the list meanwhile: the removal is built from that, not from the render
    client.store.setState((s) =>
      s.config ? { ...s, config: { ...s.config, rev: s.config.rev + 1, session_models: ['opus', 'haiku', 'x1'] } } : s,
    )
    await userEvent.click(await screen.findByRole('button', { name: 'Remove haiku' }))
    await waitFor(() => expect(cfg(client).session_models).toEqual(['opus', 'x1']))
  })

  it('keeps the next model name typed while Add is saving', async () => {
    const client = setup()
    const patch = client.patchConfig.bind(client)
    const gate = Promise.withResolvers<void>()
    vi.spyOn(client, 'patchConfig').mockImplementation(async (change) => {
      await gate.promise
      await patch(change)
    })
    renderWith(<OfferedModels readOnly={false} />, client)
    const field = screen.getByLabelText('Add a model') as HTMLInputElement
    await userEvent.type(field, 'first-model{Enter}')
    await userEvent.clear(field)
    await userEvent.type(field, 'second-model')
    await act(async () => gate.resolve())
    await waitFor(() => expect(cfg(client).session_models).toContain('first-model'))
    expect(field.value).toBe('second-model')
  })

  it('keeps at least one, and at most 12', async () => {
    const client = setup()
    client.store.setState((s) => (s.config ? { ...s, config: { ...s.config, session_models: ['opus'] } } : s))
    renderWith(<OfferedModels readOnly={false} />, client)
    expect((screen.getByRole('button', { name: 'Remove opus' }) as HTMLButtonElement).disabled).toBe(true)
    cleanup()
    client.store.setState((s) =>
      s.config ? { ...s, config: { ...s.config, session_models: Array.from({ length: 12 }, (_, i) => `m${i}`) } } : s,
    )
    renderWith(<OfferedModels readOnly={false} />, client)
    await userEvent.type(screen.getByLabelText('Add a model'), 'm99{Enter}')
    expect((await screen.findByRole('alert')).textContent).toMatch(/at most 12/)
    expect(patches(client)).toHaveLength(0)
  })

  it('a refusal shows in words; the Mac offline disables it', async () => {
    const client = setup()
    renderWith(<OfferedModels readOnly={false} />, client)
    client.failNextPatchWith('config_conflict')
    await userEvent.type(screen.getByLabelText('Add a model'), 'sonnet-next{Enter}')
    expect((await screen.findByRole('alert')).textContent).toMatch(/changed these settings at the same time/)
    expect(cfg(client).session_models).not.toContain('sonnet-next')
    cleanup()
    renderWith(<OfferedModels readOnly />, setup({ macOffline: true }))
    expect((screen.getByLabelText('Add a model') as HTMLInputElement).disabled).toBe(true)
  })

  it('renders the offered-model editor while configuration is loading', () => {
    const client = setup()
    client.store.setState({ config: null })
    renderWith(<OfferedModels readOnly={false} />, client)
    expect((screen.getByLabelText('Add a model') as HTMLInputElement).disabled).toBe(true)
  })
})

// ---- The settings page itself ---------------------------------------------------------------------------------------------
describe('SettingsScreen', () => {
  const at = (client: FakeClient, route: string) => {
    return render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter initialEntries={[route]}>
            <WherePath />
            <Routes>
              <Route path="/settings" element={<SettingsScreen />} />
              <Route path="/settings/:section" element={<SettingsScreen />} />
            </Routes>
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
  }

  it('assigns every registered section and moved control to exactly one heading', () => {
    const { result } = renderHook(useSections)
    const keys = SETTINGS_GROUPS.flatMap((g) => g.sections)
    expect(keys.toSorted()).toEqual(
      [
        ...result.current.map((s) => s.id),
        'names',
        'approvals',
        'limits',
        'report',
        'work-wording',
        'connection-keys',
      ].sort(),
    )
    expect(new Set(keys).size).toBe(keys.length)
    expect(SETTINGS_GROUPS.map((g) => g.title)).toEqual([
      'Account & devices',
      'Notifications & voice',
      'Appearance & shortcuts',
      'My agent & threads',
      'Privacy & sharing',
      'Help & updates',
      'Advanced',
    ])
  })

  it.each([
    ['account', '/settings/account-devices?section=account'],
    ['integrations', '/settings/privacy-sharing?section=integrations'],
    ['health', '/settings/help-updates?section=health'],
    ['bug-reports', '/settings/advanced?section=bug-reports'],
    ['thread-sessions', '/settings/agent-threads?section=thread-sessions'],
    ['session', '/settings/advanced?section=session'],
    ['notifications', '/settings/notifications-voice?section=notifications'],
  ])('the old /settings/%s bookmark lands on the panel that owns it, with no "original" mode', async (id, to) => {
    const client = setup()
    client.store.setState((s) => ({
      config: s.config && { ...s.config, dedicated: { ...dedicatedSettings(s.config), enabled: true } },
    }))
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter initialEntries={[`/settings/${id}`]}>
            <WhereFull />
            <Routes>
              <Route path="/settings/:section" element={<SettingsScreen />} />
            </Routes>
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
    await waitFor(() => expect(screen.getByTestId('where-full').textContent).toBe(to))
  })

  it('My agent & threads → Agent holds the guided "Set up my agent" step; Advanced has no setup panel', async () => {
    const client = setup()
    at(client, '/settings/agent-threads?section=agent')
    expect(await screen.findByRole('button', { name: 'Set up my agent' })).toBeTruthy()
    cleanup()
    at(client, '/settings/advanced')
    await screen.findByRole('navigation', { name: 'Advanced' })
    expect(screen.queryByRole('link', { name: 'Set up my agent' })).toBeNull()
  })

  it('the old Connection page opens the connection details', async () => {
    stubStatus()
    at(setup(), '/settings/connection')
    expect(await screen.findByTestId('connection-block')).toBeTruthy()
    expect(screen.getByTestId('where').textContent).toBe('/settings/help-updates')
  })

  it('every section that writes synced config is read-only, and says so, with the Mac offline (U11)', async () => {
    expect(WRITES_SYNCED_CONFIG.sort()).toEqual(
      ['agent', 'bug-reports', 'developer', 'notifications', 'session', 'storage', 'thread-sessions', 'voice'].sort(),
    )
    for (const id of ['voice', 'notifications', 'agent', 'storage', 'bug-reports', 'developer']) {
      const client = setup({ macOffline: true })
      stubStatus()
      const view = at(client, `/settings/${id}`)
      await waitFor(() => expect(document.querySelector('section')).toBeTruthy())
      // Chat sounds, driving rows and the microphone choice are device settings and stay usable offline.
      const sounds = id === 'notifications' ? screen.getByRole('switch', { name: 'Chat sounds' }) : null
      if (sounds) expect((sounds as HTMLButtonElement).disabled).toBe(false)
      const sw = [...view.container.querySelectorAll('[role="switch"], select, textarea, input[type="url"]')].filter(
        (el) => el !== sounds && !el.closest('[data-testid="driving-row"]'),
      )
      expect(sw.length, id).toBeGreaterThan(0)
      for (const el of sw)
        expect(
          (el as HTMLInputElement).disabled || el.hasAttribute('disabled'),
          `${id} ${el.outerHTML.slice(0, 60)}`,
        ).toBe(true)
      view.unmount()
    }
  })
})
