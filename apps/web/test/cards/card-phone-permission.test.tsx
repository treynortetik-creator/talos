// A permission card on a phone (rules 1-6 and 10-12): the title, the command, the two rows and "More choices".

import { ALWAYS_ALLOW_TOOLS_FEATURE, type CardT, composePermissionCard } from '@talos-app/protocol'
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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
  return { ...c, session_allow: { rules: allow, always_scope: 'main' }, ...extra } as CardT
}
const show = (card: CardT, features = [ALWAYS_ALLOW_TOOLS_FEATURE]) => {
  const client = setup({ cards: [card] })
  client.store.setState((s) => ({ ...s, presence: { ...s.presence, features } }))
  renderWith(<LiveCard id={card.id} />, client)
}
const rows = () =>
  [...document.querySelectorAll('[data-card-row]')].map((r) =>
    [...r.querySelectorAll('button')].map((b) => b.textContent),
  )
const title = () => screen.getByRole('heading').textContent
const shownCall = () => screen.getByTestId('permission-preview').textContent

describe('a permission card on a phone', () => {
  it('has Deny and More choices above Always Allow and Allow, with what Always Allow covers', () => {
    show(make())
    expect(rows()).toEqual([
      ['Deny', 'More choices'],
      ['Always Allow', 'Allow'],
    ])
    const covers = screen.getByTestId('card-always-covers')
    expect(covers.textContent).toBe('Always Allow covers the command git status.')
    expect(screen.getByRole('button', { name: 'Always Allow' }).getAttribute('aria-describedby')).toBe(covers.id)
    expect(screen.queryByRole('button', { name: /for the rest of this session/ })).toBeNull()
  })

  it('a broad rule says its warning with the line and on the button', () => {
    show(make({ rules: 'python:*' }))
    expect(screen.getByTestId('always-warning').textContent).toBe('Always allow lets the agent run ANY Python command')
    expect(screen.getByRole('button', { name: 'Always Allow' }).className).toMatch(/border-warn/)
  })

  it('from a bridge without Always allow there is one Allow', () => {
    show(make(), [])
    expect(rows()[1]).toEqual(['Allow'])
    expect(screen.queryByTestId('card-always-covers')).toBeNull()
  })

  it('More choices opens the session rule, Details and Deny with a note in place', async () => {
    const user = userEvent.setup()
    show(make())
    const more = screen.getByRole('button', { name: 'More choices' })
    expect(more.getAttribute('aria-expanded')).toBe('false')
    await user.click(more)
    const choices = within(screen.getByTestId('permission-choices'))
    expect(choices.getByRole('button', { name: /for the rest of this session/ })).toBeTruthy()
    expect(choices.getByRole('button', { name: 'Deny with a note' })).toBeTruthy()
    await user.click(choices.getByRole('button', { name: 'Details' }))
    // the full raw call
    expect(within(screen.getByTestId('approval-sheet')).getByTestId('permission-call').textContent).toBe(
      '{"command":"git status"}',
    )
  })

  it.each([
    ['a command', {}, 'Run a command?'],
    [
      'a file change',
      { tool: 'Write', input: '{"file_path":"/home/alex/a"}', rules: '/home/alex/a' },
      'Change a file?',
    ],
    ['another tool', { tool: 'WebFetch', input: '{"url":"https://example.com"}', rules: 'x' }, 'Use WebFetch?'],
  ])('the title of %s is general, never the agent\u2019s words', (_name, over, want) => {
    show(make(over))
    expect(title()).toBe(want)
  })

  it('uses Talos\u2019s explanation of the call as the title and keeps the rest of it below', () => {
    const sentence = 'Shows what changed in the project. It changes nothing.'
    show(
      make({
        extra: {
          explain: { status: 'ready', tag: 'Reads files', sentence, mismatch: false },
        } as unknown as Partial<CardT>,
      }),
    )
    expect(title()).toBe('Shows what changed in the project.')
    expect(screen.getByTestId('permission-explain-sentence').textContent).toBe('It changes nothing.')
  })

  it('shows the command itself when the call is exactly a command', () => {
    show(make())
    expect(shownCall()).toBe('git status')
    expect(screen.getByText('Command')).toBeTruthy()
    expect(screen.queryByTestId('permission-tail')).toBeNull()
  })

  it.each([
    ['another key', '{"command":"git status","cwd":"/home/alex"}'],
    ['a doubled key', '{"command":"rm x","command":"git status"}'],
    ['text that is not JSON', 'git status'],
  ])('keeps the raw call with %s', (_name, input) => {
    show(make({ input }))
    expect(screen.queryByText('Command')).toBeNull()
    expect(screen.getByText('The call')).toBeTruthy()
    // the call is not cut, so the box holds all of it and no line repeats its end
    expect(shownCall()).toContain('git status')
    expect(screen.queryByTestId('permission-tail')).toBeNull()
  })

  it.each([
    ['rm -rf build', '{"command":"rm -rf build"}', true],
    ['rm with a description beside it', '{"command":"rm a.txt","description":"tidy"}', true],
    ['a command that only mentions rm', '{"command":"echo rm"}', false],
    ['a command whose name starts with rm', '{"command":"rmdir-report"}', false],
  ])('says that files are deleted only when the call starts with rm: %s', (_name, input, deletes) => {
    show(make({ input }))
    expect(screen.queryByTestId('permission-deletes')?.textContent ?? null).toBe(
      deletes ? "Deletes files. Can't be undone." : null,
    )
  })

  it('a card that asks for a close look keeps "Allow anyway" and offers no Always Allow', () => {
    show(make({ extra: { default_no: true } }))
    expect(rows()).toEqual([['Deny', 'More choices'], ['Allow anyway']])
  })

  it('a card that cannot allow has no Allow on a phone either', () => {
    show(make({ repeated: true }))
    expect(rows()).toEqual([['Deny', 'More choices']])
    expect(screen.queryByRole('button', { name: /Allow/ })).toBeNull()
  })

  it('a plan approval keeps its own buttons', () => {
    show(make({ tool: 'ExitPlanMode', input: '{"plan":"Read, then write."}', rules: 'x' }))
    expect(rows()).toEqual([])
    expect(screen.getByRole('button', { name: 'Start this plan' })).toBeTruthy()
  })
})
