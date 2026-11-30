// Settings -> "Always allowed" (always-allow.ts): shown only to a bridge that reads the list, it lists the allowed send kinds
// with the day each was added, and Remove / Remove all write the WHOLE list back through the client's own patchConfig (an
// owner-signed config.patch). Greyed while the Mac is offline or this device is not connected.
import {
  ALWAYS_ALLOW_FEATURE,
  ALWAYS_ALLOW_TOOLS_FEATURE,
  type AlwaysAllowEntryT,
  type AlwaysToolEntryT,
  verifyOwnerFrame,
} from '@talos-app/protocol'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ALWAYS_ALLOWED_EMPTY,
  ALWAYS_ALLOWED_TITLE,
  ALWAYS_ALLOWED_TOOLS_HELP,
  AlwaysAllowedSection,
} from '../../src/features/settings/AlwaysAllowedSection.tsx'
import { NOT_CONNECTED_LINE } from '../../src/features/settings/offline.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

afterEach(() => cleanup())

const ADDED = '2026-03-04T12:00:00.000Z'

function mount(opts: {
  feature: boolean
  list?: AlwaysAllowEntryT[] | 'missing'
  tools?: AlwaysToolEntryT[]
  /** The bridge says it keeps tool rules (default: when `tools` is given). */
  toolsFeature?: boolean
  macOnline?: boolean
  link?: boolean
  fail?: boolean
}) {
  const client = createFakeClient()
  const s = client.store.getState()
  const features = (s.presence.features ?? []).filter((f) => f !== ALWAYS_ALLOW_FEATURE)
  if (!s.config) throw new Error('the fake client has no config')
  const { always_allow: _drop, ...older } = s.config
  client.store.setState({
    presence: {
      ...s.presence,
      bridge_online: opts.macOnline ?? true,
      features: [
        ...(opts.feature ? [...features, ALWAYS_ALLOW_FEATURE] : features),
        ...((opts.toolsFeature ?? opts.tools !== undefined) ? [ALWAYS_ALLOW_TOOLS_FEATURE] : []),
      ],
    },
    ...(opts.link === false ? { connection: 'reconnecting' as const } : {}),
    config:
      opts.list === 'missing'
        ? older
        : {
            ...s.config,
            timezone: 'UTC',
            always_allow: opts.list ?? [],
            ...(opts.tools ? { always_allow_tools: opts.tools } : {}),
          },
  } as never)
  if (opts.fail) client.failNextPatchWith('config_conflict')
  render(
    <ClientProvider client={client}>
      <AlwaysAllowedSection />
    </ClientProvider>,
  )
  return client
}
const patches = (c: ReturnType<typeof createFakeClient>) => c.sent.filter((f) => f.type === 'config.patch')
const TWO: AlwaysAllowEntryT[] = [
  { kind: 'email', destination: null, added_at: ADDED },
  { kind: 'publish', destination: null },
]

describe('Settings: Always allowed', () => {
  it('lists the new action kinds by name, and Remove writes the rest of the list', async () => {
    const list: AlwaysAllowEntryT[] = [
      { kind: 'generic', destination: null },
      { kind: 'schedule', destination: null },
      { kind: 'undo', destination: null },
      { kind: 'config', destination: null },
    ]
    const client = mount({ feature: true, list })
    for (const name of ['Approvals', 'Schedule changes', 'Undos', 'Settings changes'])
      expect(screen.getByText(name)).toBeTruthy()
    await userEvent.click(
      within(screen.getByTestId('always-allowed').querySelector('[data-kind="undo"]') as HTMLElement).getByRole(
        'button',
        { name: /remove/i },
      ),
    )
    await waitFor(() => expect(patches(client)).toHaveLength(1))
    expect(patches(client)[0]).toMatchObject({ patch: { always_allow: list.filter((e) => e.kind !== 'undo') } })
  })

  it('is hidden from a bridge that does not read the list', () => {
    mount({ feature: false, list: TWO })
    expect(screen.queryByText(ALWAYS_ALLOWED_TITLE)).toBeNull()
    expect(screen.queryByTestId('always-allowed')).toBeNull()
  })

  it('empty: one line saying action cards ask every time, and how a kind gets here', () => {
    mount({ feature: true })
    const box = screen.getByTestId('always-allowed')
    expect(within(box).getByText(ALWAYS_ALLOWED_TITLE)).toBeTruthy()
    expect(box.textContent).toContain(ALWAYS_ALLOWED_EMPTY)
    expect(ALWAYS_ALLOWED_EMPTY).toMatch(/ask every time/)
    expect(ALWAYS_ALLOWED_EMPTY).toMatch(/Always allow/)
    expect(screen.queryByRole('button', { name: 'Remove all' })).toBeNull()
  })

  it('an older config without the key reads as empty', () => {
    mount({ feature: true, list: 'missing' })
    expect(screen.getByTestId('always-allowed').textContent).toContain(ALWAYS_ALLOWED_EMPTY)
  })

  it('lists each kind in words, with the day it was added when known', () => {
    mount({ feature: true, list: TWO })
    const rows = screen.getAllByRole('listitem')
    expect(rows.map((r) => r.getAttribute('data-kind'))).toEqual(['email', 'publish'])
    expect(rows[0]?.textContent).toMatch(/^Emails/)
    expect(rows[0]?.textContent).toMatch(/Added .*2026/)
    expect(rows[1]?.textContent).toMatch(/^Publishing/)
    expect(rows[1]?.textContent).not.toMatch(/Added/)
    expect(screen.getByRole('button', { name: 'Remove emails' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Remove publishing' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Remove all' })).toBeTruthy()
  })

  it('Remove sends the whole list minus that kind, as one signed config.patch', async () => {
    const client = mount({ feature: true, list: TWO })
    await userEvent.click(screen.getByRole('button', { name: 'Remove emails' }))
    await waitFor(() => expect(patches(client)).toHaveLength(1))
    const frame = patches(client)[0] as Record<string, unknown>
    expect(frame.patch).toEqual({ always_allow: [{ kind: 'publish', destination: null }] })
    expect(frame).not.toHaveProperty('stepup_token')
    expect(await verifyOwnerFrame(frame, await client.publicJwk())).toBe(true)
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(1))
    expect(client.store.getState().config?.always_allow).toEqual([{ kind: 'publish', destination: null }])
  })

  it('Remove all sends [] and the empty line comes back', async () => {
    const client = mount({ feature: true, list: TWO })
    await userEvent.click(screen.getByRole('button', { name: 'Remove all' }))
    await waitFor(() => expect(patches(client)).toHaveLength(1))
    expect((patches(client)[0] as Record<string, unknown>).patch).toEqual({ always_allow: [] })
    await waitFor(() => expect(screen.getByTestId('always-allowed').textContent).toContain(ALWAYS_ALLOWED_EMPTY))
  })

  it('a refused change shows why in an alert, and the list stays as saved', async () => {
    const client = mount({ feature: true, list: TWO, fail: true })
    await userEvent.click(screen.getByRole('button', { name: 'Remove all' }))
    expect((await screen.findByRole('alert')).textContent).not.toBe('')
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    expect(client.store.getState().config?.always_allow).toHaveLength(2)
  })

  it('Mac offline: the buttons are greyed and say why; nothing is sent', async () => {
    const client = mount({ feature: true, list: TWO, macOnline: false })
    const spy = vi.spyOn(client, 'patchConfig')
    for (const b of screen.getAllByRole('button')) expect(b.hasAttribute('disabled')).toBe(true)
    expect(screen.getByTestId('always-allowed').textContent).toMatch(/has to be online/)
    await act(async () => screen.getByRole('button', { name: 'Remove all' }).click())
    expect(spy).not.toHaveBeenCalled()
  })

  it('this device not connected: greyed, and says so rather than blaming the Mac', () => {
    mount({ feature: true, list: TWO, link: false })
    for (const b of screen.getAllByRole('button')) expect(b.hasAttribute('disabled')).toBe(true)
    expect(screen.getByTestId('always-allowed').textContent).toContain(NOT_CONNECTED_LINE)
  })
})

const RULE_A: AlwaysToolEntryT = { tool: 'Bash', content: 'git status', scope: 'main', added_at: ADDED }
const RULE_B: AlwaysToolEntryT = { tool: 'Read', content: '/a/b.txt', scope: 'research', added_at: ADDED }

describe('Settings: Always allowed, tool rules', () => {
  it('lists each rule in the card words with its scope, the thread by name', () => {
    mount({ feature: true, tools: [RULE_A, RULE_B] })
    const rows = screen.getAllByRole('listitem')
    expect(rows.map((r) => r.getAttribute('data-tool-rule'))).toEqual(['Bash', 'Read'])
    expect(rows[0]?.textContent).toMatch(/^Run `git status`In the main agent · Added .*2026/)
    expect(rows[1]?.textContent).toMatch(/^Use Read on `\/a\/b.txt`In research/) // no thread of that id here: its id
    expect(ALWAYS_ALLOWED_TOOLS_HELP).toMatch(/apply from the next start of the session they belong to/)
    expect(ALWAYS_ALLOWED_TOOLS_HELP).toMatch(/a rule you remove stops from that start too/)
    expect(ALWAYS_ALLOWED_TOOLS_HELP).toMatch(/running keeps what it has until it ends/)
    expect(screen.getByTestId('always-allowed').textContent).toContain(ALWAYS_ALLOWED_TOOLS_HELP)
  })

  it('a broad rule gets its plain warning in the row and a distinct look; a narrow one has neither', () => {
    const broad: AlwaysToolEntryT = { tool: 'Bash', content: 'python:*', scope: 'main', added_at: ADDED }
    mount({ feature: true, tools: [RULE_A, broad] })
    const rows = screen.getAllByRole('listitem')
    expect(rows[0]?.hasAttribute('data-tool-rule-broad')).toBe(false)
    expect(rows[0]?.textContent).not.toContain('ANY')
    expect(rows[1]?.hasAttribute('data-tool-rule-broad')).toBe(true)
    expect(rows[1]?.textContent).toContain('Run any command starting with `python`')
    expect(rows[1]?.textContent).toContain('Always allow lets the agent run ANY Python command')
  })

  it('with only tool rules, the action-card help ("go out without a card") is not shown: a tool rule never skips a card by itself', () => {
    mount({ feature: true, tools: [RULE_A] })
    expect(screen.getByTestId('always-allowed').textContent).not.toContain('without a card')
    expect(screen.getByTestId('always-allowed').textContent).toContain(ALWAYS_ALLOWED_TOOLS_HELP)
  })

  it('names the thread when the config has it', async () => {
    const client = mount({ feature: true, tools: [] })
    const thread =
      client.store.getState().config?.threads.find((t) => t.id !== 'general') ??
      client.store.getState().config?.threads[0]
    expect(thread).toBeTruthy()
    act(() => {
      const cfg = client.store.getState().config
      if (cfg)
        client.store.setState({ config: { ...cfg, always_allow_tools: [{ ...RULE_A, scope: thread?.id as string }] } })
    })
    await waitFor(() => expect(screen.getAllByRole('listitem')[0]?.textContent).toContain(`In ${thread?.name}`))
  })

  it('Remove sends the whole tool list minus that rule, and leaves the kinds alone', async () => {
    const client = mount({ feature: true, list: TWO, tools: [RULE_A, RULE_B] })
    await userEvent.click(screen.getByRole('button', { name: /^Remove: Run `git status` In the main agent/ }))
    await waitFor(() => expect(patches(client)).toHaveLength(1))
    const frame = patches(client)[0] as Record<string, unknown>
    expect(frame.patch).toEqual({ always_allow_tools: [RULE_B] })
    expect(await verifyOwnerFrame(frame, await client.publicJwk())).toBe(true)
    await waitFor(() => expect(client.store.getState().config?.always_allow_tools).toEqual([RULE_B]))
    expect(client.store.getState().config?.always_allow).toHaveLength(2)
  })

  it('the same rule in another scope is its own row: Remove takes only the one tapped', async () => {
    const other: AlwaysToolEntryT = { ...RULE_A, scope: 'research' }
    const client = mount({ feature: true, tools: [RULE_A, other] })
    await userEvent.click(screen.getAllByRole('button', { name: /^Remove: Run `git status`/ })[1] as HTMLElement)
    await waitFor(() => expect(patches(client)).toHaveLength(1))
    expect((patches(client)[0] as Record<string, unknown>).patch).toEqual({ always_allow_tools: [RULE_A] })
  })

  it('Remove all covers the tool rules too, in the same patch', async () => {
    const client = mount({ feature: true, list: TWO, tools: [RULE_A] })
    await userEvent.click(screen.getByRole('button', { name: 'Remove all' }))
    await waitFor(() => expect(patches(client)).toHaveLength(1))
    expect((patches(client)[0] as Record<string, unknown>).patch).toEqual({ always_allow: [], always_allow_tools: [] })
    await waitFor(() => expect(screen.getByTestId('always-allowed').textContent).toContain(ALWAYS_ALLOWED_EMPTY))
  })

  it('only tool rules (no kinds) still show the list and Remove all', () => {
    mount({ feature: true, tools: [RULE_A] })
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Remove all' })).toBeTruthy()
  })

  it('a bridge that does not keep tool rules: they are not shown, and Remove all does not name the key', async () => {
    const client = mount({ feature: true, list: TWO, tools: [RULE_A], toolsFeature: false })
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    await userEvent.click(screen.getByRole('button', { name: 'Remove all' }))
    await waitFor(() => expect(patches(client)).toHaveLength(1))
    expect((patches(client)[0] as Record<string, unknown>).patch).toEqual({ always_allow: [] })
  })

  it('a refused Remove shows why and the rule stays', async () => {
    const client = mount({ feature: true, tools: [RULE_A], fail: true })
    await userEvent.click(screen.getByRole('button', { name: /^Remove: Run/ }))
    expect((await screen.findByRole('alert')).textContent).not.toBe('')
    expect(client.store.getState().config?.always_allow_tools).toEqual([RULE_A])
  })
})
