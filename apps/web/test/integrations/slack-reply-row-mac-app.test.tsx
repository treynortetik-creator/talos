// The Mac app's own window: the row points at Mac Permissions & Startup only when the app says in its user agent that it has the field
// (TalosFeatures/slack-bot-token). An app that does not say so is told the field is coming; a command is never shown on a Mac.
import { SHELL_FEATURE_SLACK_BOT_TOKEN } from '@talos-app/protocol'
import { cleanup, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConnectionDetail } from '../../src/features/integrations/index.tsx'
import { DESKTOP_UA_MARK } from '../../src/lib/native/detect.ts'
import { installShell } from '../../src/lib/native/shell.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

async function inMacApp(features: string) {
  const scope: Record<string, unknown> = {
    webkit: { messageHandlers: { talos: { postMessage: () => {} } } },
    navigator: { userAgent: `Mozilla/5.0${DESKTOP_UA_MARK}1.0 TalosFeatures/${features}` },
  }
  scope.top = scope
  vi.stubGlobal('navigator', scope.navigator) // the page reads its own user agent for the feature list
  expect(installShell(scope)).not.toBeNull()
  const client = setup()
  const created = await client.api.connections.create({
    integration: 'slack',
    name: "Slack (agent's bot)",
    filters: {},
    fields: { identity: 'bot' },
  } as never)
  client.store.setState((s) => (s.config ? { ...s, config: { ...s.config, slack_reply: {} } } : s))
  renderWith(<ConnectionDetail connectionId={created.id} />, client)
  await screen.findByTestId('conn-status')
  return screen.getByTestId('slack-reply-row').textContent ?? ''
}

describe('the Mac app window', () => {
  it('an app that lists slack-bot-token: Mac Permissions & Startup, never a command', async () => {
    expect(SHELL_FEATURE_SLACK_BOT_TOKEN).toBe('slack-bot-token')
    const t = await inMacApp(`pick-folder,${SHELL_FEATURE_SLACK_BOT_TOKEN}`)
    expect(t).toContain('Set it up in Mac Permissions & Startup on this Mac.')
    expect(t).not.toMatch(/talos-app/)
  })
})
