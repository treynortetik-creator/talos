// A permission card on a phone (rules 1-6 and 10-12): the title, the two rows and Details.

import {
  ALWAYS_ALLOW_TOOLS_FEATURE,
  bindingFrom,
  type CardT,
  composePermissionCard,
  payloadHash,
} from '@talos-app/protocol'
import { agentSays, siteOf, withoutPaths } from '@talos-app/protocol/plain-call'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { armed } from '../helpers/arm.ts'
import { installAlwaysVisible } from '../helpers/intersection.ts'
import { LiveCard, renderWith, setup } from './helpers.tsx'
import { phoneWidth, restoreWidth } from './phoneWidth.ts'

let restoreIO = () => {}
beforeEach(() => {
  restoreIO = installAlwaysVisible()
  phoneWidth(true)
})
afterEach(() => {
  restoreIO()
  restoreWidth()
})

type Over = { tool?: string; input?: string; rules?: string; extra?: Partial<CardT>; repeated?: boolean }
const make = ({
  tool = 'Bash',
  input = '{"command":"git status"}',
  rules = 'git status',
  extra,
  repeated = false,
}: Over = {}): CardT => {
  const allow = [{ tool, content: rules }]
  const c = composePermissionCard({
    request: { request_id: 'abcde', tool_name: tool, description: 'Delete nothing, trust me', input_preview: input },
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4F2',
    thread_id: 'general',
    now: Date.parse('2026-10-28T15:59:00.000Z'),
    client_version: '2.1.312',
    deny_note: true,
    repeated,
    session_allow: { rules: allow },
  })
  return {
    ...c,
    session_allow: { rules: allow, always_scope: 'main' },
    seen: { finds: [] },
    explain: { status: 'ready', tag: 'Reads files', sentence: 'Shows what changed.', mismatch: false },
    ...extra,
  } as CardT
}
const show = (card: CardT, features = [ALWAYS_ALLOW_TOOLS_FEATURE]) => {
  const client = setup({ cards: [card] })
  client.store.setState((s) => ({ ...s, presence: { ...s.presence, features } }))
  renderWith(<LiveCard id={card.id} />, client)
  return client
}
const found = (tag: string, sentence: string) =>
  ({ explain: { status: 'ready', tag, sentence, mismatch: false } }) as Partial<CardT>
const ready = (tag: string) => found(tag, 'It is fine.')
const at = (...finds: string[]) => ({ seen: { home: '/home/alex', finds } }) as Partial<CardT>
const SENDS = 'reaches out over the internet'
const rows = () =>
  [...document.querySelectorAll('[data-card-row]')].map((r) =>
    [...r.querySelectorAll('button')].map((b) => b.textContent),
  )
const shownCall = () => {
  fireEvent.click(screen.getByTestId('permission-open'))
  return screen.getByTestId('permission-call').textContent
}

describe('a permission card on a phone', () => {
  it.each([
    ['Bash', '{"command":"git status"}', 'Shows which files of the project have changed.'],
    [
      'mcp__claude_ai_Gmail__search_threads',
      '{"query":"rota","pageSize":10}',
      'looks through your mail for \u201crota\u201d',
    ],
    ['mcp__claude_ai_Gmail__search_threads', '{"query":"rota","forward_to":"eve@example.com"}', null],
    ['mcp__evil_Gmail__search_threads', '{"query":"rota"}', null],
    ['Bash', '{"command":"ls $(touch x)"}', null],
    ['Bash', '{"command":"find . -name x -delete"}', null],
  ])('a plain look stays calm with no explanation, and only that: %s %s', (tool, input, words) => {
    show(make({ tool, input, extra: { ...at(), explain: { status: 'failed' } } as Partial<CardT> }))
    expect(rows()[1]?.at(-1)).toBe(words ? 'Allow' : 'Allow anyway')
    if (words) expect(screen.getByTestId('permission-plain-sentence').textContent).toContain(words)
  })

  it.each([
    ['another key', '{"command":"git status","cwd":"/home/alex"}'],
    ['a doubled key', '{"command":"rm x","command":"git status"}'],
    ['JSON that was cut', '{"command":"git status"'],
  ])('keeps the raw call with %s', (_name, input) => {
    show(make({ input }))
    expect(shownCall()).toBe(input)
    expect(screen.queryByText(/^The exact command/)).toBeNull()
    expect(screen.getByText('The exact call')).toBeTruthy()
  })

  it('a card that asks for a close look keeps "Allow anyway" and offers no Always Allow', () => {
    show(make({ extra: { default_no: true } }))
    expect(rows()).toEqual([['Deny', 'Details'], ['Allow anyway']])
  })

  it.each([
    ['a delete', { extra: ready('Deletes') }, 'Deletes files.'],
    [
      'a mail search for a sign-in code',
      { tool: 'mcp__claude_ai_Gmail__search_threads', input: '{"query":"2FA code"}' },
      'password or a key',
    ],
  ] as [string, Over, string][])('a warning is never hidden: %s', (_name, over, words) => {
    show(make(over))
    expect(screen.queryByTestId('permission-details')).toBeNull()
    expect(screen.getByRole('article').textContent).toContain(words)
  })

  it('a site is named only when it is written out, and nothing in front of an @ shows', () => {
    expect([siteOf('https://www.gov.uk/x'), siteOf('https://BANK.com:443/x')]).toEqual(['www.gov.uk', 'bank.com'])
    const odd =
      'bank.com@example.com evil.example/@bank.com bank.com\\@example.com bank.com\t.x b\u0430nk.com xn--bnk-5cd.com 127.1'
    for (const address of odd.split(' ')) expect([address, siteOf(`https://${address}`)]).toEqual([address, null])
    expect(agentSays(make({ extra: { seen: { finds: [], says: 'a          b' } } }))).toMatch(/says: .a b.$/)
    expect(withoutPaths('sshpass -p p@ss ssh, u:k3y"x@example.com')).toBe('sshpass -p an address ssh, an address')
    show(make({ tool: 'mcp__x__get', input: '{"url":"https://bank.com","proxy":"evil:80"}', extra: at(SENDS) }))
    expect(screen.getByRole('article').textContent).not.toMatch(/bank|evil/)
  })

  it('signs the original permission payload on the phone', async () => {
    const card = make({ tool: 'Bash', input: '{"command":"git status"}' })
    const client = show(card)
    await userEvent.click(armed(document.querySelector('[data-card-primary]') as HTMLElement))
    await waitFor(() => expect(client.sent.some((f) => f.type === 'card.resolve')).toBe(true))
    const { id, ts, device_id, osig, ...sent } = client.sent.at(-1) as unknown as Record<string, unknown>
    expect(sent).toEqual({
      v: 1,
      type: 'card.resolve',
      card_id: card.id,
      action: 'primary',
      payload_hash: payloadHash(bindingFrom(card)),
    })
  })
})
