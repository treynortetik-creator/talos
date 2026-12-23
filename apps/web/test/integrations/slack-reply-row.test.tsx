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

describe('status words and where to set the token up', () => {
  it('set: the sentence follows the switch, so it never says a card is asked for when none is', async () => {
    await rig({ status: 'set', auto: true })
    const on = screen.getByTestId('slack-reply-row').textContent ?? ''
    expect(on).toContain('replies go out without a card')
    expect(on).not.toContain('approve each reply on a card')
    cleanup()
    await rig({ status: 'set' })
    expect(screen.getByTestId('slack-reply-row').textContent).toContain('you approve each reply on a card')
  })
})

describe('the switch', () => {
  const SWITCH = /Let my agent reply in Slack without asking/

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
})
