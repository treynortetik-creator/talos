// A tool-permission row in Needs you / Done reads as the call, not "Allow Bash?".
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
  it('a pending row shows the command', () => {
    const c = perm('aaaaa', 'touch /tmp/r23-b.txt')
    renderWith(<HomeScreen />, setup({ cards: [c] }))
    const row = screen.getByText('Allow Bash?').closest('li') as HTMLElement
    expect(row.textContent).toContain('touch /tmp/r23-b.txt')
    expect(row.textContent).not.toMatch(/Allow\?$/)
  })

  it('a decided row still tells the call apart', () => {
    const c = perm('bbbbb', 'touch /tmp/r23-c.txt', {
      state: 'resolved',
      result: { ok: true, text: 'Sent to Claude Code' },
    })
    renderWith(<HomeScreen />, setup({ cards: [c] }))
    expect(document.body.textContent).toContain('touch /tmp/r23-c.txt')
  })

  it('a failed row keeps the reason it was not sent, beside the call', () => {
    const c = perm('ccccc', 'touch /tmp/r23-d.txt', {
      state: 'failed',
      result: {
        ok: false,
        text: 'Not sent: Claude Code is not connected to Talos right now (the session may have ended).',
      },
    })
    renderWith(<HomeScreen />, setup({ cards: [c] }))
    expect(document.body.textContent).toContain('Not sent: Claude Code is not connected')
    expect(document.body.textContent).toContain('touch /tmp/r23-d.txt')
  })

  it('a multi-line command is flagged, so the first line does not stand in for the whole call', () => {
    const c = perm('ddddd', 'echo hello\nrm -rf ~/Documents')
    renderWith(<HomeScreen />, setup({ cards: [c] }))
    const row = screen.getByText('Allow Bash?').closest('li') as HTMLElement
    expect(row.textContent).toContain('2 lines: echo hello')
  })

  it('the line count comes before a first line too long for the row', () => {
    const c = perm('fffff', `echo ${'x'.repeat(300)}\nrm -rf ~/Documents`)
    renderWith(<HomeScreen />, setup({ cards: [c] }))
    const row = screen.getByText('Allow Bash?').closest('li') as HTMLElement
    expect(row.textContent).toContain('2 lines: echo xxx')
  })

  it("a Talos tool's extra lines are counted too", () => {
    const c = {
      ...composePermissionCard({
        request: {
          request_id: 'ggggg',
          tool_name: 'mcp__talos-app__create_thread',
          description: '',
          input_preview: JSON.stringify({ name: 'Plans', note: 'second' }),
        },
        card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4Eggggg',
        thread_id: 'general',
        now: Date.now(),
        client_version: '2.1.312',
      }),
    }
    renderWith(<HomeScreen />, setup({ cards: [c] }))
    expect(document.body.textContent).toMatch(/2 lines: /)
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
