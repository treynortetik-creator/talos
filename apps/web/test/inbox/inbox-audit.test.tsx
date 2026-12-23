// UI audit #2380: the Inbox list has the screen while its conversation is empty, one empty message, one filled button.
import type { MessageT } from '@talos-app/protocol'
import { screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openLinkLabel } from '../../src/features/inbox/logic.ts'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { makeItem, renderWith, setup } from '../cards/helpers.tsx'

const GMAIL = 'https://mail.google.com/mail/u/0/#all/18c0aa11bb22cc00'

function openInbox(
  client: FakeClient,
  history: { hasMore: boolean; unavailable?: 'mac_offline' } = { hasMore: false },
) {
  client.loadHistory = vi.fn(async () => history)
  return renderWith(<ThreadScreen />, client, '/t/inbox', '/t/:thread')
}
const say = (client: FakeClient, rows: MessageT[]) =>
  client.store.setState((s) => ({ ...s, messages: { ...s.messages, inbox: rows } }))
// the scroll box, not the <section> of the same name inside it
const list = () => screen.getAllByRole('region', { name: 'Inbox' }).find((el) => el.tabIndex === 0) as HTMLElement

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('the Inbox list and its conversation (CD06)', () => {
  it('still says why earlier messages are missing, and offers to load them, while the Mac is offline', async () => {
    const client = setup({ inbox: [makeItem({ title: 'One' })] })
    say(client, [])
    openInbox(client, { hasMore: false, unavailable: 'mac_offline' })
    expect(await screen.findByText(/live on your Mac/)).toBeTruthy()
    expect(screen.getByTestId('load-earlier')).toBeTruthy()
    expect(list().className).not.toContain('max-h-')
  })
})

describe('an Inbox item (CD33)', () => {
  it('names the place from the address, never from what the sender calls itself', () => {
    expect(openLinkLabel(GMAIL)).toBe('Open in Gmail')
    expect(openLinkLabel('https://github.com/a/b/pull/1')).toBe('Open in GitHub')
    expect(openLinkLabel('https://calendar.google.com/calendar/event?eid=x')).toBe('Open in Google Calendar')
    expect(openLinkLabel('https://yourteam.atlassian.net/browse/A-1')).toBe('Open in Jira')
    expect(openLinkLabel('https://yourteam.slack.com/archives/C1/p1')).toBe('Open in Slack')
    expect(openLinkLabel('https://linear.app/x/issue/A-1')).toBe('Open in Linear')
    // anything else is its own host, look-alikes included
    expect(openLinkLabel('https://www.example.com/post')).toBe('Open on example.com')
    expect(openLinkLabel('https://www.google.com/search?q=x')).toBe('Open on google.com')
    expect(openLinkLabel('https://mail.google.com.example.com/')).toBe('Open on mail.google.com.example.com')
    expect(openLinkLabel('https://notgithub.com/a')).toBe('Open on notgithub.com')
    expect(openLinkLabel('https://github.com@example.com/a')).toBe('Open on example.com')
  })
})
