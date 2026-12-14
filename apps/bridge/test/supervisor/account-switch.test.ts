// Claude Code's "This session belongs to another account" Select (issue 1288): read exactly, and the keys planned for it. The screens are
// SYNTHETIC (apps/desktop/Tests/Fixtures/synthetic/README.md): written from the issue's own text, with placeholder accounts, not captured.
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { WorkerDialogT } from '@talos-app/protocol'
import { detectPrompt, readAccountConfirm, readDialog } from '../../src/supervisor/dialog-reader.ts'
import {
  ACCOUNT_CONFIRM_WINDOW_MS,
  type AccountBind,
  AccountSwitchRecord,
  keyRefusal,
} from '../../src/supervisor/key-guard.ts'
import { liveScreen } from '../../src/supervisor/screen.ts'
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

describe('the account-switch Select is read exactly', () => {
  it('the fixture reads as account_switch with both accounts, its four rows in order and the cursor on the first', () => {
    const d = readDialog(SWITCH, SWITCH_COLOURED)
    expect(d).toMatchObject({
      kind: 'account_switch',
      subject: 'a@example.com → b@example.com',
      options: OPTIONS,
      cursor: 0,
      accounts: { started: 'a@example.com', current: 'b@example.com' },
    })
  })
  it('it reads with the cursor on any row, and takes the cursor from the coloured capture', () => {
    for (let n = 0; n < 4; n++) {
      const s = withCursor(n)
      expect(readDialog(s.plain, s.coloured)?.cursor).toBe(n)
    }
    // a cursor row that is not the coloured one is not the Select Claude draws
    const s = withCursor(1)
    expect(readDialog(s.plain, withCursor(2).coloured)).toBeNull()
  })
  it('the live screen names it, and the generic prompt detector leaves it alone (nothing is announced twice)', () => {
    expect(liveScreen(SWITCH)).toMatchObject({ kind: 'account_switch' })
    expect(detectPrompt(SWITCH)).toBeNull()
  })
  it('a row that does not belong refuses it: another account in the Copy row, an extra row, a missing footer, a fifth option', () => {
    const swap = (from: string, to: string) => SWITCH.map((r) => r.replace(from, to))
    expect(readDialog(swap('Copy to b@example.com', 'Copy to c@example.com'))).toBeNull()
    expect(readDialog(swap('again for a@example.com', 'again for c@example.com'))).toBeNull()
    expect(readDialog(SWITCH.filter((r) => !r.includes('Change login')))).toBeNull()
    expect(readDialog(SWITCH.filter((r) => !r.includes('Enter to confirm')))).toBeNull()
    expect(readDialog([...SWITCH.slice(0, -2), '   Another option', '', SWITCH.at(-1) as string])).toBeNull()
  })
  it('the same words in a conversation that goes on to the input box are not the screen', () => {
    const quoted = [...SWITCH, '', ...IDLE]
    expect(readDialog(quoted)).toBeNull()
    expect(liveScreen(quoted).kind).not.toBe('account_switch')
  })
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
  it('a plan is made only for the offered screen: another pair of accounts, or any other row, gets no key', () => {
    const other = SWITCH.map((r) => r.replaceAll('b@example.com', 'c@example.com'))
    expect(planKeys(offered(), readDialog(other), 0)).toBeNull()
    expect(planKeys(offered(), null, 0)).toBeNull()
    // the card has one button: there is no second row to choose
    expect(planKeys(offered(), readDialog(SWITCH), 1)).toBeNull()
    // an offer that held another row (Copy) is no offer for this screen
    expect(planKeys({ ...offered(), options: [OPTIONS[2] as string] }, readDialog(SWITCH), 0)).toBeNull()
    expect(planKeys({ ...offered(), options: [OPTIONS[0] as string] }, readDialog(SWITCH), 0)).toBeNull()
  })
})

describe('the confirm screen that follows', () => {
  it('a Select that offers Continue is read, with the row to press', () => {
    expect(readAccountConfirm(CONFIRM)).toMatchObject({ options: ['Continue', 'Go back'], cursor: 0, continueRow: 0 })
  })
  it('it is not read when the first screen is still there, when Continue is not exactly one row, or when no footer shows', () => {
    expect(readAccountConfirm(SWITCH)).toBeNull()
    expect(readAccountConfirm(IDLE)).toBeNull()
    expect(readAccountConfirm(CONFIRM.map((r) => r.replace('Go back', 'Continue')))).toBeNull()
    expect(readAccountConfirm(CONFIRM.filter((r) => !r.includes('Enter to confirm')))).toBeNull()
    expect(readAccountConfirm(CONFIRM.map((r) => r.replace('Continue', 'Copy session')))).toBeNull()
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
  it('the confirm screen must speak of the question\'s accounts, or of "an account"; any other Select with a Continue row gets no key', () => {
    const intent = { type: 'dialog', kind: 'account_confirm' } as const
    const other = CONFIRM.map((r) => r.replace('Switch this session to b@example.com?', 'Apply the update?'))
    expect(readAccountConfirm(other)).not.toBeNull() // it reads as a Select with one Continue row, and that is all it is
    expect(keyRefusal(other, intent, bound(100))).toEqual({ why: 'account_confirm_unbound' })
    // one of the two accounts, or the word, is enough
    const named = CONFIRM.map((r) => r.replace('b@example.com', 'a@example.com'))
    expect(keyRefusal(named, intent, bound(100))).toBeNull()
    const word = CONFIRM.map((r) => r.replace('Switch this session to b@example.com?', 'Use this Account?'))
    expect(keyRefusal(word, intent, bound(100))).toBeNull()
    // another pair of accounts in the record does not match this screen
    expect(
      keyRefusal(other, intent, { accounts: { started: 'x@example.com', current: 'y@example.com' }, ageMs: 100 }),
    ).toEqual({
      why: 'account_confirm_unbound',
    })
  })
  it("a pane's record is its own and is good for one key", () => {
    const here = new AccountSwitchRecord()
    const elsewhere = new AccountSwitchRecord()
    expect(here.peek(1000)).toBeNull()
    here.note(PAIR, 1000)
    expect(here.peek(1500)).toEqual({ accounts: PAIR, ageMs: 500 })
    expect(elsewhere.peek(1500)).toBeNull() // another pane never holds it
    here.spend()
    expect(here.peek(1600)).toBeNull()
  })
  it('the input box is never typed into while the account question is on the pane', () => {
    const under = [...IDLE.slice(0, -4), ...SWITCH]
    expect(keyRefusal(under, { type: 'box', holds: 'empty' })).not.toBeNull()
  })
})
