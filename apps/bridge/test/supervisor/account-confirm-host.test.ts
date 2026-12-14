// The tmux host's memory of the account question's answer (issue 1288): the screen after it gets its one key only on the pane whose row-4
// Enter just went, once, and within the window. tmux itself is a stub (no process starts): the host reads the screen the stub shows and the
// keys it was told to send are recorded. The screens are the SYNTHETIC ones (apps/desktop/Tests/Fixtures/synthetic/README.md).
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ACCOUNT_CONFIRM_WINDOW_MS } from '../../src/supervisor/key-guard.ts'
import type { RunResult } from '../../src/supervisor/proc.ts'
import { systemIdentity } from '../../src/supervisor/proc.ts'
import { TmuxPtyHost } from '../../src/supervisor/tmux-host.ts'

const SYN = resolve(import.meta.dir, '../../../desktop/Tests/Fixtures/synthetic')
const text = (name: string) => readFileSync(resolve(SYN, `${name}.txt`), 'utf8')
const SWITCH = text('account-switch')
const CONFIRM = text('account-confirm')

const ok = (out = ''): RunResult => ({ ok: true, status: 0, out, err: '', timedOut: false })

/** The cursor on row `n` of the account question (the fixture has it on the first row). */
function switchWithCursor(n: number): string {
  const rows = SWITCH.split('\n')
  const first = rows.findIndex((r) => r.includes('Exit Claude Code'))
  const marked = rows.map((r, i) => {
    if (i < first || i >= first + 4) return r
    return (i - first === n ? ' ❯ ' : '   ') + r.replace(/^\s*❯?\s*/, '')
  })
  return marked.join('\n')
}

/** A host on a stubbed tmux that shows `screen.text` and records every key sent. */
function stubbed(screen: { text: string }) {
  const sent: string[] = []
  const h = new TmuxPtyHost({
    tmux: 'tmux',
    configPath: '/nonexistent/tmux.conf',
    session: 'agent',
    socket: 'stub',
    identity: systemIdentity,
    launchDir: '/nonexistent/launch',
    run: async (argv) => {
      if (argv.includes('capture-pane')) return ok(screen.text)
      if (argv.includes('if-shell')) sent.push(argv.at(-1) as string)
      return ok()
    },
  })
  ;(h as unknown as { paneId: string }).paneId = '%1'
  return { h, sent }
}

describe('the account confirm screen is bound to the question answered on the same pane', () => {
  it('a row-4 Enter on the question opens the one key for the screen after it, and that key spends it', async () => {
    const screen = { text: switchWithCursor(3) }
    const { h, sent } = stubbed(screen)
    expect(await h.sendDialogKey('Enter', 'account_switch')).toBe('sent')
    screen.text = CONFIRM
    expect(await h.sendDialogKey('Enter', 'account_confirm')).toBe('sent')
    expect(sent).toHaveLength(2)
    // spent: a second key for the confirm screen is refused
    expect(await h.sendDialogKey('Enter', 'account_confirm')).toBe('refused')
    expect(h.lastKeyRefusal()).toEqual({ why: 'account_confirm_unbound' })
    expect(sent).toHaveLength(2)
  })
  it('with no account question answered before it, the confirm screen gets no key', async () => {
    const { h, sent } = stubbed({ text: CONFIRM })
    expect(await h.sendDialogKey('Enter', 'account_confirm')).toBe('refused')
    expect(h.lastKeyRefusal()).toEqual({ why: 'account_confirm_unbound' })
    expect(sent).toEqual([])
  })
  it("another pane's answer does not open this pane's confirm screen", async () => {
    const one = { text: switchWithCursor(3) }
    const a = stubbed(one)
    const b = stubbed({ text: CONFIRM })
    expect(await a.h.sendDialogKey('Enter', 'account_switch')).toBe('sent')
    expect(await b.h.sendDialogKey('Enter', 'account_confirm')).toBe('refused')
    expect(b.sent).toEqual([])
  })
  it('an Enter on any other row of the question is refused and opens nothing (Copy, Exit and Change login are never the answer)', async () => {
    for (const row of [0, 1, 2]) {
      const screen = { text: switchWithCursor(row) }
      const { h, sent } = stubbed(screen)
      expect(await h.sendDialogKey('Enter', 'account_switch')).toBe('refused')
      expect(h.lastKeyRefusal()).toEqual({ why: 'account_switch_row' })
      expect(sent).toEqual([])
      screen.text = CONFIRM
      expect(await h.sendDialogKey('Enter', 'account_confirm')).toBe('refused')
      expect(sent).toEqual([])
    }
    // row 4 is sent; an arrow stays allowed on any row
    const { h, sent } = stubbed({ text: switchWithCursor(3) })
    expect(await h.sendDialogKey('Enter', 'account_switch')).toBe('sent')
    expect(sent).toHaveLength(1)
    const up = stubbed({ text: switchWithCursor(1) })
    expect(await up.h.sendDialogKey('Down', 'account_switch')).toBe('sent')
  })
  it('a confirm screen that shows after the window gets no key', async () => {
    const screen = { text: switchWithCursor(3) }
    const { h, sent } = stubbed(screen)
    const real = Date.now
    try {
      let now = 1_000_000
      Date.now = () => now
      expect(await h.sendDialogKey('Enter', 'account_switch')).toBe('sent')
      now += ACCOUNT_CONFIRM_WINDOW_MS + 1
      screen.text = CONFIRM
      expect(await h.sendDialogKey('Enter', 'account_confirm')).toBe('refused')
      expect(sent).toHaveLength(1)
    } finally {
      Date.now = real
    }
  })
})
