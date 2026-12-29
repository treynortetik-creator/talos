// UI audit #2380: where a link in the Inbox leads.
import { expect, it } from 'vitest'
import { openLinkLabel } from '../../src/features/inbox/logic.ts'

const GMAIL = 'https://mail.google.com/mail/u/0/#all/18c0aa11bb22cc00'

it('names the place from the address, never from what the sender calls itself', () => {
  expect(openLinkLabel(GMAIL)).toBe('Open in Gmail')
  expect(openLinkLabel('https://mail.google.com.example.com/')).toBe('Open on mail.google.com.example.com')
  expect(openLinkLabel('https://github.com@example.com/a')).toBe('Open on example.com')
})
