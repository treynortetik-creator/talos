// A tool-permission row in Needs you / Done is in plain words: the call and its result stay on the card.
import { composePermissionCard } from '@talos-app/protocol'
import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { HomeScreen } from '../../src/features/home/HomeScreen.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

const perm = (id: string, command: string, over: Record<string, unknown> = {}) => ({
  ...composePermissionCard({
    request: {
      request_id: id,
      tool_name: 'Bash',
      description: '',
      input_preview: JSON.stringify({ command }),
    },
    card_id: `c_01JBF3V7Q8K2M4N6P8R0S2T4E${id}`,
    thread_id: 'general',
    now: Date.now(),
    client_version: '2.1.312',
  }),
  ...over,
})

describe('permission rows on Home', () => {
  it('a pending row asks in words, with the warning of its card, and never shows the command', () => {
    const c = perm('aaaaa', 'rm /tmp/r23-b.txt')
    renderWith(<HomeScreen />, setup({ cards: [c] }))
    const row = screen.getByText('Delete a file?').closest('li') as HTMLElement
    expect(row.textContent).toContain("Deletes files. Can't be undone.")
    expect(row.textContent).not.toContain('r23-b')
  })

  it('a failed row shows neither the call nor the raw result', () => {
    const c = perm('ccccc', 'touch /tmp/r23-d.txt', { state: 'failed', result: { ok: false, text: 'spawn ENOENT' } })
    renderWith(<HomeScreen />, setup({ cards: [c] }))
    expect(document.body.textContent).toContain('Open it to see what happened.')
    expect(document.body.textContent).not.toMatch(/ENOENT|r23-d/)
  })

  it('a call that may have gone through keeps the warning to check first', () => {
    const text = 'The app took too long to answer. It may still have gone through, so check before you try again.'
    const at = new Date().toISOString()
    const c = perm('ddddd', 'x', {
      kind: 'app_action',
      state: 'failed',
      result: { ok: false, text, at, ran: 'unknown' },
    })
    renderWith(<HomeScreen />, setup({ cards: [c] }))
    expect(document.body.textContent).toContain('check before you try again')
  })

  it('an older bridge placeholder is never shown as the call', () => {
    const c = perm('eeeee', 'x', {
      body: 'This call is too long to show here whole. Approve or deny it at the Mac.',
      state: 'resolved',
      result: { ok: true, text: 'Sent to Claude Code' },
    })
    renderWith(<HomeScreen />, setup({ cards: [c] }))
    expect(document.body.textContent).not.toContain('too long to show here whole')
  })
})
