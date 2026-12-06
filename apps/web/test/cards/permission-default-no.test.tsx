// A permission card whose request asked not to open on approve (`default_no`): Deny comes first and the caution shows, whatever other
// note the card carries (a hidden or redacted part, an older Claude Code). Allow stays where the card allows it.
import { Card, composePermissionCard, PERMISSION_DEFAULT_NO_WARNING } from '@talos-app/protocol'
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { installAlwaysVisible } from '../helpers/intersection.ts'
import { LiveCard, renderWith, setup } from './helpers.tsx'

const make = (o: { defaultNo?: boolean; preview?: string } = {}) =>
  composePermissionCard({
    request: {
      request_id: 'abcde',
      tool_name: 'Bash',
      description: 'Push the branch',
      input_preview: o.preview ?? '{"command": "git push origin main"}',
    },
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4G0',
    thread_id: 'general',
    now: Date.parse('2026-10-28T15:00:00.000Z'),
    client_version: '2.1.312',
    ...(o.defaultNo ? { default_no: true } : {}),
  })

let restoreIO = () => {}
beforeEach(() => {
  restoreIO = installAlwaysVisible()
})
afterEach(() => restoreIO())

// Deny is the primary button (not the plain danger one) when it comes first
const denyFirst = () => !screen.getByRole('button', { name: 'Deny' }).className.includes('text-danger')

describe('a card that asked not to open on approve', () => {
  it('carries the caution as its note, with Deny in the primary place', () => {
    const c = make({ defaultNo: true })
    expect(c.warning).toBe(PERMISSION_DEFAULT_NO_WARNING)
    renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
    expect(screen.getByText(PERMISSION_DEFAULT_NO_WARNING)).toBeTruthy()
    expect(denyFirst()).toBe(true)
    expect((screen.getByRole('button', { name: 'Allow anyway' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('a redacted call: the hidden note is the card note, yet Deny is still first and the caution still shows', () => {
    const c = make({ defaultNo: true, preview: '{"token": "[REDACTED]"}' })
    expect(c.warning).not.toBe(PERMISSION_DEFAULT_NO_WARNING)
    expect(c.default_no).toBe(true)
    renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
    expect(screen.getByTestId('permission-default-no').textContent).toBe(PERMISSION_DEFAULT_NO_WARNING)
    expect(denyFirst()).toBe(true)
  })

  it('the sheet shows the caution too', async () => {
    const c = make({ defaultNo: true, preview: '{"token": "[REDACTED]"}' })
    renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
    await userEvent.click(screen.getByTestId('permission-open'))
    expect(within(screen.getByTestId('approval-sheet')).getByTestId('approval-default-no')).toBeTruthy()
  })

  it('a card without it: Deny keeps its usual place and no caution shows (the control)', () => {
    const c = make()
    renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
    expect(screen.queryByTestId('permission-default-no')).toBeNull()
    expect(denyFirst()).toBe(false)
  })

  it('a card from an older bridge, with the note but no default_no field, still puts Deny first', async () => {
    const { default_no: _gone, ...older } = make({ defaultNo: true })
    const c = Card.parse(older)
    expect(c.default_no).toBeUndefined()
    expect(c.warning).toBe(PERMISSION_DEFAULT_NO_WARNING)
    renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
    expect(denyFirst()).toBe(true)
    await userEvent.click(screen.getByTestId('permission-open'))
    const sheet = within(screen.getByTestId('approval-sheet'))
    expect(sheet.getByRole('button', { name: 'Deny' }).className.includes('text-danger')).toBe(false)
  })

  it('a value this app does not know reads as unset', () => {
    const c = Card.parse({ ...make(), default_no: 'yes' })
    expect(c.default_no).toBeUndefined()
  })
})
