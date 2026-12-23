// Claude Code's "This session belongs to another account" Select (issue 1288): read exactly, and the keys planned for it. The screens are
// SYNTHETIC (apps/desktop/Tests/Fixtures/synthetic/README.md): written from the issue's own text, with placeholder accounts, not captured.
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { WorkerDialogT } from '@talos-app/protocol'
import { readDialog } from '../../src/supervisor/dialog-reader.ts'
import { ACCOUNT_CONFIRM_WINDOW_MS, type AccountBind, keyRefusal } from '../../src/supervisor/key-guard.ts'
import { parseCapture } from '../../src/supervisor/tmux-commands.ts'
import { planKeys } from '../../src/worker-lifecycle/worker-dialogs.ts'

const SYN = resolve(import.meta.dir, '../../../desktop/Tests/Fixtures/synthetic')
const rows = (name: string) => parseCapture(readFileSync(resolve(SYN, `${name}.txt`), 'utf8'))
const SWITCH = rows('account-switch')
const SWITCH_COLOURED = rows('account-switch.ansi')
const CONFIRM = rows('account-confirm')
const IDLE = parseCapture(readFileSync(resolve(SYN, '../real-2.1.318/empty-input.txt'), 'utf8'))

const OPTIONS = [
  'Exit Claude Code',
  'Change login',
  'Copy to b@example.com and continue',
  "Continue, and don't ask again for a@example.com → b@example.com",
]
const ON = '\u001b[38;5;153m'
const OFF = '\u001b[39m'

/** The screen with the cursor on option `n` (the real Select moves it with the arrow keys): plain, and coloured the way the cursor row is. */
function withCursor(n: number): { plain: string[]; coloured: string[] } {
  const first = SWITCH.findIndex((r) => r.includes('Exit Claude Code'))
  const plain = [...SWITCH]
  const coloured = [...SWITCH]
  OPTIONS.forEach((label, i) => {
    plain[first + i] = i === n ? ` ❯ ${label}` : `   ${label}`
    coloured[first + i] = i === n ? ` ${ON}❯ ${label}${OFF}` : `   ${label}`
  })
  return { plain, coloured }
}

/** The offer the supervisor makes for this screen when the owner's accounts are not known: ONE choice, the fourth row. */
const offered = (): WorkerDialogT => ({
  id: 'A'.repeat(22),
  kind: 'account_switch',
  subject: 'a@example.com → b@example.com',
  options: [OPTIONS[3] as string],
  cursor: 0,
  seen_at: '2026-12-13T12:00:00.000Z',
  expires_at: '2026-12-14T12:00:00.000Z',
})

describe('the keys planned for it', () => {
  it('from every cursor row the plan ends on the fourth row: never Copy, never Exit, never a blind Enter', () => {
    for (let start = 0; start < 4; start++) {
      const s = withCursor(start)
      const fresh = readDialog(s.plain, s.coloured)
      const keys = planKeys(offered(), fresh, 0)
      expect(keys).not.toBeNull()
      const plan = keys as string[]
      expect(plan.at(-1)).toBe('Enter')
      expect(plan.slice(0, -1).every((k) => k === 'Up' || k === 'Down')).toBe(true)
      let at = start
      for (const k of plan.slice(0, -1)) at += k === 'Down' ? 1 : -1
      expect(at).toBe(3)
      expect(OPTIONS[at]).toStartWith("Continue, and don't ask again")
    }
  })
})

const PAIR = { started: 'a@example.com', current: 'b@example.com' }
/** The record the pane keeps after the account question's row-4 Enter, `ageMs` ago. */
const bound = (ageMs: number): AccountBind => ({ accounts: PAIR, ageMs })

describe('the key guard for the two screens', () => {
  it('account_switch keys go only to that screen; account_confirm keys only to the confirm screen, right after the question', () => {
    expect(keyRefusal(SWITCH_COLOURED, { type: 'dialog', kind: 'account_switch' })).toBeNull()
    expect(keyRefusal(CONFIRM, { type: 'dialog', kind: 'account_confirm' }, bound(500))).toBeNull()
    expect(keyRefusal(CONFIRM, { type: 'dialog', kind: 'account_switch' })).toEqual({ why: 'not_account_switch' })
    expect(keyRefusal(SWITCH, { type: 'dialog', kind: 'account_confirm' }, bound(500))).toEqual({
      why: 'not_account_confirm',
    })
    expect(keyRefusal(IDLE, { type: 'dialog', kind: 'account_switch' })).toEqual({ why: 'not_account_switch' })
    expect(keyRefusal(IDLE, { type: 'dialog', kind: 'account_confirm' }, bound(500))).toEqual({
      why: 'not_account_confirm',
    })
  })
  // R1-2: the confirm screen is bound to the question before it, not to any Select with one Continue row
  it('the confirm screen gets no key without the account question answered just before on that pane', () => {
    const intent = { type: 'dialog', kind: 'account_confirm' } as const
    expect(keyRefusal(CONFIRM, intent)).toEqual({ why: 'account_confirm_unbound' })
    expect(keyRefusal(CONFIRM, intent, null)).toEqual({ why: 'account_confirm_unbound' })
    expect(keyRefusal(CONFIRM, intent, bound(ACCOUNT_CONFIRM_WINDOW_MS))).toBeNull()
    expect(keyRefusal(CONFIRM, intent, bound(ACCOUNT_CONFIRM_WINDOW_MS + 1))).toEqual({
      why: 'account_confirm_unbound',
    })
    expect(keyRefusal(CONFIRM, intent, bound(-1))).toEqual({ why: 'account_confirm_unbound' })
  })
})
