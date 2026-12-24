// Issue 2375. A question card is named "Question" (the "Needs you" pill is only there while it waits), an answered one folds to
// one line. Card times are written as the message times are (the same helpers, the device's zone: #1777); these tests run in UTC.
import {
  ACCOUNT_SWITCH_CHOICE_PREFIX,
  type CardT,
  composeDialogCard,
  composePermissionCard,
  DIALOG_KINDS,
  DIALOG_OPENED_TEXT,
  type DialogKindT,
  dialogAnswerText,
  SIGNIN_DONE_TEXT,
  type WorkerDialogT,
} from '@talos-app/protocol'
import { fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { formatExpiry } from '../../src/features/cards/util.ts'
import { restoreDeviceZone, setDeviceZone } from '../helpers/device-zone.ts'
import { installAlwaysVisible } from '../helpers/intersection.ts'
import { LiveCard, renderWith, setup } from './helpers.tsx'

const NOW = Date.parse('2026-12-21T18:55:00.000Z') // a Monday
const at = new Date(NOW).toISOString()

restoreDeviceZone()
let restoreIO = () => {}
beforeEach(() => {
  setDeviceZone('UTC')
  restoreIO = installAlwaysVisible()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})
afterEach(() => {
  vi.useRealTimers()
  restoreIO()
})

const dialog = (over: Partial<CardT> = {}, d: Partial<WorkerDialogT> = {}): CardT => ({
  ...(composeDialogCard({
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4H0',
    dialog: {
      id: 'k3Xv9QpT2mLw8ZrNa5HdBe',
      kind: 'trust',
      subject: '~/Documents/x',
      options: ['No, exit', 'Yes, I trust this folder'],
      cursor: 1,
      seen_at: at,
      expires_at: new Date(NOW + 900_000).toISOString(),
      ...d,
    },
    thread_id: 'general',
    thread_name: 'General',
    now: NOW,
  }) as CardT),
  ...over,
})
const answered = (text: string): Partial<CardT> => ({
  state: 'done',
  resolution: { action: 'primary', at, edited: false, payload_hash: 'sha256:x', by: 'Test phone' },
  result: { ok: true, text, at, ran: true },
})
const show = (card: CardT) => {
  const client = setup({ cards: [card] })
  renderWith(<LiveCard id={card.id} />, client)
  return client
}
const article = () => screen.getByRole('article')
const line = () => screen.getByTestId('collapse-line').textContent

describe('CD27: a question card', () => {
  it('answered: one line with the answer and the time, nothing else of the card but its title', () => {
    show(dialog(answered('Trusted ~/Documents/x')))
    expect(line()).toBe('You answered: Trusted ~/Documents/x, 6:55 PM')
    expect(article().textContent).toBe('You answered: Trusted ~/Documents/x, 6:55 PMTrust this folder?')
    expect(article().className).toContain('p-3') // the folded cards' size
    expect(article().className).not.toContain('p-4')
    expect(screen.queryByTestId('dialog-subject')).toBeNull()
  })

  it('a tap opens the folded card: the folder, the result and who answered are all still there; another folds it', () => {
    show(dialog(answered('Trusted ~/Documents/x')))
    const status = screen.getByRole('button')
    expect(status.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(status)
    expect(status.getAttribute('aria-expanded')).toBe('true')
    expect(article().textContent).toContain('Question · General')
    expect(screen.getByTestId('dialog-subject').textContent).toBe('~/Documents/x')
    expect(screen.getByTestId('dialog-result').textContent).toBe('Trusted ~/Documents/x')
    expect(screen.getByTestId('dialog-meta').textContent).toBe(
      'Answered on Test phone · 6:55 PM · your agent is starting',
    )
    fireEvent.click(status)
    expect(screen.queryByTestId('dialog-result')).toBeNull()
  })

  // What each kind of prompt can be answered with, and whether the bridge's result for it (`dialogAnswerText`) names the answer. A
  // new kind has to be added here, and so has its folded line decided.
  const KINDS: Record<DialogKindT, { d: Partial<WorkerDialogT>; named: boolean }> = {
    trust: { d: {}, named: true },
    mcp_consent: { d: { subject: 'github', options: ['Use this server', 'Continue without it'] }, named: true },
    login: { d: { subject: null, options: [], cursor: null }, named: false },
    dev_channels: { d: { subject: 'server:talos', options: ['I am using this locally', 'Exit'] }, named: true },
    bypass: { d: { subject: null, options: ['No, exit', 'Yes, I accept'] }, named: true },
    tool_permission: { d: { subject: 'Bash: ls', options: ['Allow once', 'Deny'] }, named: true },
    agent_question: {
      d: { subject: 'Which one?', options: ['Red', 'Not now', 'Other\u2026'], free_text: 2 },
      named: true,
    },
    usage_limit: { d: { subject: 'Resets at 9 PM', options: ['Stop and wait', 'Switch model'] }, named: false },
    generic_select: { d: { subject: 'Pick a theme', options: ['Dark mode', 'Light mode'] }, named: true },
    account_switch: {
      d: { subject: 'a \u2192 b', options: [`${ACCOUNT_SWITCH_CHOICE_PREFIX}this pair`], cursor: 0 },
      named: true,
    },
  }
  const everyAnswer = DIALOG_KINDS.flatMap((kind) => {
    const full = dialog({}, { kind, ...KINDS[kind].d }).payload as Pick<
      WorkerDialogT,
      'subject' | 'options' | 'free_text'
    >
    return full.options
      .filter((_, i) => i !== full.free_text)
      .map((label): [DialogKindT, string, string] => [kind, label, dialogAnswerText(kind, full.subject, label)])
  })

  it.each(everyAnswer)('%s answered "%s" says "You answered" only when the result is the answer', (kind, _l, text) => {
    show(dialog(answered(text), { kind, ...KINDS[kind].d }))
    const words = text.replace(/\.$/, '')
    expect(line()).toBe(KINDS[kind].named ? `You answered: ${words}, 6:55 PM` : `${words}, 6:55 PM`)
  })

  const IMPORT: Partial<WorkerDialogT> = {
    id: 'cimp01JBF3V7Q8K2M4N6P8R0S2T4H0',
    kind: 'agent_question',
    subject: 'Import your Chrome logins into the Talos browser? Pick the Chrome profile to copy them from.',
    options: ['Work', 'Not now'],
    cursor: null,
  }
  it.each<[string, Partial<WorkerDialogT>, string, string]>([
    ['import, Not now', IMPORT, 'Nothing was imported.', 'Nothing was imported, 6:55 PM'],
    [
      'import, a profile',
      IMPORT,
      '42 cookies imported; 3 skipped (3 expired).',
      '42 cookies imported; 3 skipped (3 expired), 6:55 PM',
    ],
    [
      'import, a profile with the name of its result',
      { ...IMPORT, options: ['1 cookie imported.', 'Not now'] },
      '1 cookie imported.',
      '1 cookie imported, 6:55 PM',
    ],
    [
      'a sign-in code',
      { ...KINDS.login.d, kind: 'login' },
      SIGNIN_DONE_TEXT,
      'Signed in. The session that was waiting is starting again, 6:55 PM',
    ],
    ['a sign-in on the Mac', { ...KINDS.login.d, kind: 'login' }, DIALOG_OPENED_TEXT, 'Opened on the Mac, 6:55 PM'],
    [
      'a prompt whose result is none of its answers',
      {},
      'Something else happened.',
      'Something else happened, 6:55 PM',
    ],
  ])('%s: the result stands on its own, never as what the owner answered', (_n, d, text, want) => {
    show(dialog(answered(text), d))
    expect(line()).toBe(want)
  })

  it('a hidden character shows as a token, whether the bridge marked it or not', () => {
    const { unmount } = renderWith(
      <LiveCard id="c_01JBF3V7Q8K2M4N6P8R0S2T4H0" />,
      setup({
        cards: [dialog(answered(dialogAnswerText('trust', '~/a\u202eb', 'Yes')), { subject: '~/a\u202eb' })],
      }),
    )
    expect(line()).toBe('You answered: Trusted ~/a\u27e6U+202E\u27e7b, 6:55 PM')
    unmount()
    show(dialog(answered('Went to ~/a\u202eb')))
    expect(line()).toBe('Went to ~/a\u27e6U+202E\u27e7b, 6:55 PM')
  })

  it.each<[string, Partial<CardT>]>([
    [
      'nothing pressed',
      {
        ...answered('Answer on the Mac'),
        state: 'failed',
        result: { ok: false, text: 'Answer on the Mac', at, ran: false },
      },
    ],
    [
      'closed',
      {
        state: 'superseded',
        result: { ok: true, text: "The session isn't waiting on this any more.", at, ran: false },
      },
    ],
    ['expired', { state: 'expired' }],
  ])('%s: nobody\'s answer stood, so it never folds to "You answered" and never says it needs you', (_n, over) => {
    show(dialog(over))
    expect(screen.queryByTestId('collapse-line')).toBeNull()
    expect(screen.getByTestId('dialog-result')).toBeTruthy()
    expect(article().textContent).not.toMatch(/you answered|needs you/i)
  })
})

describe('CD29: card times are written as message times are', () => {
  it('an expiry names the day in words: today, tomorrow, this week, later, another year (the helper #1777 made)', () => {
    const f = (iso: string) => formatExpiry(iso, NOW)
    expect(f('2026-12-21T19:06:00Z')).toBe('7:06 PM')
    expect(f('2026-12-22T19:06:00Z')).toBe('tomorrow 7:06 PM')
    expect(f('2026-12-24T19:06:00Z')).toBe('Thu 7:06 PM')
    expect(f('2026-12-28T19:06:00Z')).toBe('Dec 28, 7:06 PM')
    expect(f('2027-01-04T19:06:00Z')).toBe('Jan 4, 2027, 7:06 PM')
  })

  it('a permission card a week from its end: "Expires Dec 28, 7:06 PM if untouched"', () => {
    const card = composePermissionCard({
      request: {
        request_id: 'abcde',
        tool_name: 'Bash',
        description: 'List files',
        input_preview: '{"command": "ls"}',
      },
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4H1',
      thread_id: 'general',
      now: NOW + 11 * 60_000,
      client_version: '2.1.312',
    })
    show(card)
    fireEvent.click(screen.getByTestId('permission-open'))
    expect(screen.getByTestId('card-expiry').textContent).toBe('Expires Dec 28, 7:06 PM if untouched')
  })
})
