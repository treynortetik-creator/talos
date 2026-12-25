// Permission cards for Talos's own tools (#1782): plain title and summary, never the tool id or raw JSON as the face of the card.
import {
  AGENT_SETTING_PATHS,
  composePermissionCard,
  describeValue,
  labelOfPath,
  type PermissionRequestT,
} from '@talos-app/protocol'
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { faceWords, talosToolWords } from '../../src/features/cards/talosToolWords.ts'
import { installAlwaysVisible } from '../helpers/intersection.ts'
import { LiveCard, renderWith, setup } from './helpers.tsx'

const NOW = Date.parse('2030-03-05T15:00:00.000Z')
const make = (tool_name: string, input: unknown, extra: object = {}) =>
  composePermissionCard({
    request: {
      request_id: 'abcde',
      tool_name,
      description: 'Change a setting',
      input_preview: JSON.stringify(input),
    },
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4E0',
    thread_id: 'general',
    now: NOW,
    client_version: '2.1.312',
    ...extra,
  })

let restore = () => {}
beforeEach(() => {
  restore = installAlwaysVisible()
})
afterEach(() => restore())

const req = (tool_name: string, input_preview: string): PermissionRequestT => ({
  request_id: 'abcde',
  tool_name,
  description: 'x',
  input_preview,
})
const words = (tool: string, input: unknown) => talosToolWords(req(`mcp__talos-app__${tool}`, JSON.stringify(input)))
const propose = { thread_id: 'general', reason: 'You asked', changes: [{ path: 'theme', value: 'dark' }] }

describe('a permission card for a Talos tool', () => {
  it('config_propose: a plain title and summary, no tool id and no raw JSON on the card face', () => {
    const c = make('mcp__talos-app__config_propose', propose)
    renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
    expect(screen.getByRole('heading').textContent).toBe('Change a Talos setting: Colour theme to \u201cdark\u201d')
    const face = screen.getAllByTestId('permission-preview').map((p) => p.textContent)
    expect(face).toEqual([
      'Colour theme: \u201cdark\u201d',
      "Why, in your agent's words: \u201cYou asked\u201d",
      'There is a little more to this in Details.',
    ])
    expect(screen.getByRole('heading').textContent).not.toContain('mcp__talos-app__')
    expect(screen.getByRole('button', { name: /^Allow:/ })).toBeTruthy()
  })

  it('Details still shows the whole raw call, to its real end', async () => {
    const c = make('mcp__talos-app__config_propose', propose)
    renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
    await userEvent.click(screen.getByTestId('permission-open'))
    const sheet = screen.getByTestId('permission-details')
    expect(within(sheet).getByTestId('permission-call').textContent).toContain('"changes"')
    expect(sheet.textContent).toContain('mcp__talos-app__config_propose')
    expect(screen.getByTestId('permission-tail').textContent).toContain('"value":"dark"}]}')
  })

  it('the bound title and body are unchanged, so every other app still accepts Allow', () => {
    const c = make('mcp__talos-app__config_propose', propose)
    expect(c.title).toBe('Allow mcp__talos-app__config_propose?')
    expect(c.body).toContain('"changes"')
  })

  it('another Talos tool gets its table title; a name outside the closed list gets none', () => {
    expect(words('restart_main', {})?.title).toBe('Restart the main agent')
    expect(words('restart_main', {})?.lines).toEqual(['No details.'])
    expect(words('wake_me', { a: 1 })?.lines).toEqual(['a: 1'])
  })

  it('several changes read as one line each, with the reason', () => {
    const two = { ...propose, changes: [...propose.changes, { path: 'alerts', value: true }] }
    expect(words('config_propose', two)).toEqual({
      title: 'Change 2 Talos settings',
      lines: ['Colour theme → "dark"', 'alerts → true', 'Why: "You asked"', 'In thread: "general"'],
    })
  })

  it('job_steps: the card names the job and its steps, never a change of settings', () => {
    const start = { name: 'Trip \u2192 Rome', steps: ['Find flights', 'Book'] }
    const said = words('job_steps', { thread_id: 'g', start })
    expect(said && faceWords(said)).toMatchObject({ title: 'Keep track of a longer job?', unsure: false })
    expect(said?.lines.slice(0, 3)).toEqual(['Job: "Trip \u2192 Rome"', 'Step 1: "Find flights"', 'Step 2: "Book"'])
    expect(words('job_steps', { start, done: 'x' })).toBeUndefined()
  })

  it('wake_me: the time in everyday words; anything but a plain time stays as it was written', () => {
    const face = (input: object) => faceWords(words('wake_me', input) ?? { title: '', lines: [] }).lines[0]
    expect(face({ in_minutes: 30 })).toBe('In 30 minutes')
    expect(face({ at: '2026-12-25T09:00' })).toBe('When: Friday, December 25, 2026, 9:00 AM')
    const odd = ['2026-02-31T09:00', '2026-12-25T09:00:30', '2026-12-25T09:00+13:45', 'soon']
    expect(odd.map((at) => face({ at }))).toEqual(odd.map((at) => `When: \u201c${at}\u201d`))
  })

  it.each([
    ['an unknown tool', 'mcp__talos-app__brand_new_tool'],
    ['a spoofed name with a double underscore', 'mcp__talos-app__x__y'],
    ['a name that starts with an underscore', 'mcp__talos-app___config_propose'],
    ['a look-alike of a real tool', 'mcp__talos-app__config_propose_x'],
    ['another server', 'mcp__other__config_propose'],
  ])('%s falls back to the raw card', (_n, tool) => {
    expect(talosToolWords(req(tool, '{}'))).toBeUndefined()
  })

  it('fails closed: anything not shown whole falls back to the raw card', () => {
    const cp = 'mcp__talos-app__config_propose'
    const one = (value: unknown, extra: object = {}) =>
      req(cp, JSON.stringify({ ...propose, changes: [{ path: 'theme', value }], ...extra }))
    expect(talosToolWords(req(cp, 'nope'))).toBeUndefined() // bad JSON
    expect(talosToolWords(req(cp, '[1]'))).toBeUndefined() // not an object
    expect(talosToolWords(req(cp, '{"changes":[]}'))).toBeUndefined() // no rows
    expect(talosToolWords(req(cp, '{"changes":[{"path":3,"value":1}]}'))).toBeUndefined() // an invalid row
    expect(talosToolWords(one('x'.repeat(61)))).toBeUndefined() // overlong value (would be clipped)
    expect(talosToolWords(one('dark', { surprise: 1 }))).toBeUndefined() // a field the words do not show
    const nine = Object.fromEntries([...Array(9).keys()].map((n) => [`k${n}`, n]))
    expect(talosToolWords(req('mcp__talos-app__wake_me', JSON.stringify(nine)))).toBeUndefined() // 9 fields
    expect(talosToolWords(req('mcp__talos-app__wake_me', 'nope'))).toBeUndefined()
    // hidden reasons (a redacted part): raw
    expect(talosToolWords(req(cp, JSON.stringify({ ...propose, reason: '[REDACTED]' })))).toBeUndefined()
  })

  it('marks a newline and U+2028 in a value, in the title and the lines', () => {
    const w = words('config_propose', { ...propose, changes: [{ path: 'topic', value: 'a\nb\u2028c' }] })
    expect(w?.title).not.toMatch(/[\n\u2028]/)
    expect(w?.title).toContain('⏎')
    expect(w?.lines.join('')).not.toMatch(/[\n\u2028]/)
    expect(w?.lines[0]).toContain('⏎')
  })

  it('a call that fails closed is named by its tool, with the raw call in Details', async () => {
    const c = make('mcp__talos-app__config_propose', { changes: [] })
    renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
    expect(screen.getByRole('heading').textContent).toBe('Use the connector \u201ctalos-app\u201d?')
    await userEvent.click(screen.getByTestId('permission-open'))
    expect(screen.getByTestId('permission-call').textContent).toContain('changes')
  })

  it('a tool that is not Talos\u2019s own gets its own title', () => {
    const c = make('Bash', { command: 'ls' })
    renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
    expect(screen.getByRole('heading').textContent).toBe('Look into a folder?')
  })

  // R1-1: a value is its JSON text, so different values never read the same
  it('values that differ read differently: quotes, null, numbers and trailing spaces', () => {
    const line = (v: unknown) => words('wake_me', { text: v })?.lines[0]
    const all = ['empty', '', null, '1', 1, 'x', 'x ', true, 'true'].map((v) => line(v))
    expect(new Set(all).size).toBe(all.length)
    expect(line('empty')).toBe('text: "empty"')
    expect(line(null)).toBe('text: null')
    expect(line(1)).toBe('text: 1')
    expect(line('x ')).toBe('text: "x "')
    const cfg = (v: unknown) => words('config_propose', { ...propose, changes: [{ path: 'p', value: v }] })?.lines[0]
    expect(new Set([cfg(null), cfg(''), cfg('null'), cfg('1'), cfg(1)]).size).toBe(5)
  })

  // R1-2: a repeated key hides the first value from JSON.parse
  it('a repeated key at any depth falls back to the raw card', () => {
    const w = (preview: string) => talosToolWords(req('mcp__talos-app__wake_me', preview))
    expect(w('{"text":"rm -rf ~","text":"ls"}')).toBeUndefined()
    expect(w('{"a":{"b":1,"b":2}}')).toBeUndefined()
    expect(w('{"a":[{"b":1,"b":2}]}')).toBeUndefined()
    expect(w('{"text": "ls", "other": {"text": "x"}}')?.lines).toEqual(['text: "ls"', 'other: {"text":"x"}'])
    const cp = '{"thread_id":"g","reason":"r","reason":"r2","changes":[{"path":"theme","value":"dark"}]}'
    expect(talosToolWords(req('mcp__talos-app__config_propose', cp))).toBeUndefined()
  })

  // R1-3
  it('a card that loses Allow stays raw, even with a valid config_propose input', () => {
    const c = make('mcp__talos-app__config_propose', propose, { repeated: true })
    renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
    expect(screen.queryByRole('button', { name: /^Allow:/ })).toBeNull()
    expect(screen.getByRole('heading').textContent).toBe('Use the connector \u201ctalos-app\u201d?')
    expect(screen.queryByTestId('permission-preview')).toBeNull()
  })

  it('config_propose: 8 changes are shown, 9 fall back to raw', () => {
    const n = (k: number) => ({ ...propose, changes: [...Array(k).keys()].map((i) => ({ path: `p${i}`, value: i })) })
    expect(words('config_propose', n(8))?.title).toBe('Change 8 Talos settings')
    expect(words('config_propose', n(9))).toBeUndefined()
  })

  it('a line too long when its parts are put together falls back to raw', () => {
    const long = { ...propose, changes: [{ path: 'p'.repeat(120), value: 'v'.repeat(120) }] }
    expect(words('config_propose', long)).toBeUndefined()
    expect(words('wake_me', { ['k'.repeat(120)]: 'v'.repeat(120) })).toBeUndefined()
  })

  // R1-4: the settings card's own label for a known path, its value words only when they say more than the value and stay unambiguous
  it('every known setting label belongs to one path', () => {
    const rows = AGENT_SETTING_PATHS.filter((p) => p !== 'threads')
    const labels = rows.map((p) => labelOfPath(p))
    expect(new Set(labels).size).toBe(labels.length)
    expect(rows.every((p) => labelOfPath(p) !== p)).toBe(true)
  })

  // value words only when they add something: 7 and "7" both read "7 days", true and the string "on" both read "on", and when_voice
  // and never both read "never", so the JSON text tells them apart; a path the settings card does not know, or a thread path, stays raw
  it.each<[string, unknown, string]>([
    ['media_keep_days', null, `${labelOfPath('media_keep_days')} → for good`],
    ['media_keep_days', 7, `${labelOfPath('media_keep_days')} → 7`],
    ['notifications.master', true, `${labelOfPath('notifications.master')} → true`],
    ['voice_notes.reply_with_voice', 'when_voice', 'Spoken replies → "when_voice"'],
    ['voice_notes.reply_with_voice', 'never', 'Spoken replies → "never"'],
    ['nope.x', 1, 'nope.x → 1'],
    ['threads.a b.name', 'x', 'threads.a b.name → "x"'],
  ])('%s set to %j reads by its label, its value in words only when that is clear', (path, value, said) => {
    const title = words('config_propose', { ...propose, changes: [{ path, value }] })?.title
    expect(title).toBe(`Change a Talos setting: ${said}`)
  })

  it('a value the setting cannot hold gets no settings words', () => {
    expect(describeValue('media_keep_days', null)).toBe('for good')
    const window = words('config_propose', { ...propose, changes: [{ path: 'quiet_window', value: true }] })
    expect(window?.title).not.toContain('undefined')
  })
})
