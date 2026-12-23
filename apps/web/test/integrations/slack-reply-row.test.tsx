// #1812 part 2b: the "Reply as the bot" row on a Slack bot connection's page: the status words from `slack_reply` (written by the bridge
// only; no key, no row), where to set the token up (never a command on a Mac), and the owner's switch "Let my agent reply in Slack
// without asking" (an ordinary owner-signed config.patch).
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { ConnectionDetail } from '../../src/features/integrations/index.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => cleanup())

type Status = 'none' | 'set' | 'invalid'
async function rig(
  o: {
    identity?: 'bot' | 'owner'
    reply?: Record<string, { name: string; status: Status }> | 'absent'
    status?: Status
    host?: 'host/mac' | 'host/linux' | 'host/windows' | null
    auto?: boolean
  } = {},
) {
  const client = setup()
  const created = await client.api.connections.create({
    integration: 'slack',
    name: o.identity === 'owner' ? 'Slack' : "Slack (agent's bot)",
    filters: {},
    fields: { identity: o.identity ?? 'bot' },
  } as never)
  client.store.setState((s) => ({
    ...s,
    presence: { ...s.presence, features: o.host === null ? [] : [o.host ?? 'host/linux'] },
    ...(s.config
      ? {
          config: {
            ...s.config,
            ...(o.reply === 'absent'
              ? {}
              : { slack_reply: o.reply ?? { [created.id]: { name: created.name, status: o.status ?? 'set' } } }),
            ...(o.auto ? { slack_auto_reply: { [created.id]: true } } : {}),
          },
        }
      : {}),
  }))
  renderWith(<ConnectionDetail connectionId={created.id} />, client)
  await screen.findByTestId('conn-status')
  return { client, id: created.id }
}

describe('the row appears only when the bridge wrote slack_reply', () => {
  it('an old bridge (no key): no row', async () => {
    await rig({ reply: 'absent' })
    expect(screen.queryByTestId('slack-reply-row')).toBeNull()
    expect(screen.queryByText(/reply in Slack without asking/i)).toBeNull()
  })

  it('your own Slack messages (not a bot connection): no row, whatever the bridge wrote', async () => {
    await rig({ identity: 'owner' })
    expect(screen.queryByTestId('slack-reply-row')).toBeNull()
  })

  it('a bot connection of a bridge that supports it: the row, even when no connection has a token yet', async () => {
    await rig({ reply: {} })
    expect(screen.getByTestId('slack-reply-row')).toBeTruthy()
  })
})

describe('status words and where to set the token up', () => {
  it('none, from an older bridge that says Linux: says there is no token and, as for an unknown computer, names no command', async () => {
    await rig({ reply: {} })
    const row = screen.getByTestId('slack-reply-row')
    expect(row.textContent).toMatch(/No bot token is saved on this computer/)
    expect(row.textContent).toContain('Set it up on the computer your agent runs on.')
    expect(row.textContent).not.toMatch(/talos-app/)
  })

  it('on a Mac it points at Mac Permissions & Startup and never shows a command', async () => {
    await rig({ reply: {}, host: 'host/mac' })
    const row = screen.getByTestId('slack-reply-row')
    // this Mac app does not list the field yet (the other file installs a Mac app that does): no Settings words, no command either
    expect(row.textContent).toContain('Saving a bot token from this Mac comes with the next app update.')
    expect(row.textContent).not.toContain('Mac Permissions & Startup')
    expect(row.textContent).not.toMatch(/talos-app/)
  })

  it("an older bridge's 'windows', and no host heard, both show no command (it could be a Mac)", async () => {
    await rig({ reply: {}, host: 'host/windows' })
    expect(screen.getByTestId('slack-reply-row').textContent).not.toMatch(/talos-app/)
    cleanup()
    localStorage.clear()
    await rig({ reply: {}, host: null })
    expect(screen.getByTestId('slack-reply-row').textContent).not.toMatch(/talos-app/)
  })

  it('set: a token is saved and each reply asks first', async () => {
    await rig({ status: 'set' })
    const row = screen.getByTestId('slack-reply-row')
    expect(row.textContent).toMatch(/A bot token is saved on this computer/)
    expect(row.textContent).not.toMatch(/talos-app/) // nothing to set up
  })

  it('set: the sentence follows the switch, so it never says a card is asked for when none is', async () => {
    await rig({ status: 'set', auto: true })
    const on = screen.getByTestId('slack-reply-row').textContent ?? ''
    expect(on).toContain('replies go out without a card')
    expect(on).not.toContain('approve each reply on a card')
    cleanup()
    await rig({ status: 'set' })
    expect(screen.getByTestId('slack-reply-row').textContent).toContain('you approve each reply on a card')
  })

  it('invalid: the token stopped working, and it says to save a new one', async () => {
    await rig({ status: 'invalid' })
    const row = screen.getByTestId('slack-reply-row')
    expect(row.textContent).toMatch(/stopped working/)
    expect(row.textContent).toContain('Save a new one.')
    expect(row.textContent).not.toMatch(/talos-app/)
  })

  it("another connection's status is not this one's", async () => {
    await rig({ reply: { cn_other: { name: 'n', status: 'set' } } })
    expect(screen.getByTestId('slack-reply-row').textContent).toMatch(/No bot token is saved/)
  })
})

describe('the switch', () => {
  const SWITCH = /Let my agent reply in Slack without asking/

  it('is off by default, with the warning line', async () => {
    await rig()
    const row = screen.getByTestId('slack-reply-row')
    const sw = within(row).getByRole('switch', { name: SWITCH })
    expect(sw.getAttribute('aria-checked')).toBe('false')
    expect(row.textContent).toContain(
      'Replies go out as the bot with no card. Everyone in that DM or thread sees them. Only replies to people who messaged the bot first; every reply is listed in this thread.',
    )
  })

  it('turning it on is one signed config.patch of that connection, no passkey; turning it off sends null', async () => {
    const { client, id } = await rig()
    const sw = within(screen.getByTestId('slack-reply-row')).getByRole('switch', { name: SWITCH })
    fireEvent.click(sw)
    await waitFor(() => expect(client.store.getState().config?.slack_auto_reply?.[id]).toBe(true))
    expect(client.sent.at(-1)).toMatchObject({ type: 'config.patch', patch: { slack_auto_reply: { [id]: true } } })
    expect(client.sent.at(-1)).not.toHaveProperty('stepup_token')
    await waitFor(() =>
      expect(
        within(screen.getByTestId('slack-reply-row'))
          .getByRole('switch', { name: SWITCH })
          .getAttribute('aria-checked'),
      ).toBe('true'),
    )
    fireEvent.click(within(screen.getByTestId('slack-reply-row')).getByRole('switch', { name: SWITCH }))
    await waitFor(() => expect(client.store.getState().config?.slack_auto_reply?.[id]).toBeUndefined())
    expect(client.sent.at(-1)).toMatchObject({ patch: { slack_auto_reply: { [id]: null } } })
  })

  it('shows the saved state when it is already on', async () => {
    await rig({ auto: true })
    expect(
      within(screen.getByTestId('slack-reply-row')).getByRole('switch', { name: SWITCH }).getAttribute('aria-checked'),
    ).toBe('true')
  })
})
