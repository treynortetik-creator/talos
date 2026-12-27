// UI audit #2380: where a link in the Inbox leads.
import { expect, it } from 'vitest'
import { openLinkLabel } from '../../src/features/inbox/logic.ts'

const GMAIL = 'https://mail.google.com/mail/u/0/#all/18c0aa11bb22cc00'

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
