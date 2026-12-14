// A thread whose resumed session opens on Claude Code's "This session belongs to another account" question (issue 1288): its needs_you says so, the
// line names both accounts (and never "something Talos does not type into"). Read whole, the supervisor answers it by itself and says so in one quiet
// line; when it cannot finish, the card with its one button stands. Plain tests (no golden trace): the screens are the synthetic ones, written from the issue.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DIALOG_CARD_WAIT_MS, NEEDS_YOU_UNTYPEABLE, WORKER_TIMING } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { parseCapture } from '../../src/supervisor/tmux-commands.ts'
import { PYTHON_RULES } from '../../src/supervisor/worker-hook.ts'
import { workersJsonPath } from '../../src/worker/files.ts'
import { cleanupHomes, live, setup, TRIP } from './harness.ts'
import { discardTraces } from './trace.ts'

// no golden trace for these (they are new): the recorders are dropped, and the python trust rules are off as in the scenario files
const savedRules = { ...PYTHON_RULES }
beforeEach(() => Object.assign(PYTHON_RULES, { preferredDir: null, trustedOwner: process.getuid?.() ?? 0 }))
const signIns: string[] = []
/** A login home whose Claude config backups hold the two accounts the synthetic question names: both are earlier sign-ins, so Talos may answer it. */
function signedInHome(emails = ['a@example.com', 'b@example.com']): string {
  const h = mkdtempSync(join(tmpdir(), 'talos-signins-'))
  signIns.push(h)
  mkdirSync(join(h, '.claude', 'backups'), { recursive: true })
  for (const [i, e] of emails.entries())
    writeFileSync(
      join(h, '.claude', 'backups', `.claude.json.backup.${i}`),
      JSON.stringify({ oauthAccount: { emailAddress: e } }),
    )
  return h
}
afterEach(() => {
  for (const h of signIns.splice(0)) rmSync(h, { recursive: true, force: true })
  Object.assign(PYTHON_RULES, savedRules)
  discardTraces()
  cleanupHomes()
})

const SYN = join(import.meta.dir, '../../../desktop/Tests/Fixtures/synthetic')
const SCREEN = parseCapture(readFileSync(join(SYN, 'account-switch.txt'), 'utf8'))
const COLOURED = parseCapture(readFileSync(join(SYN, 'account-switch.ansi.txt'), 'utf8'))
const NAMED = [{ ...TRIP, name: 'Trip' }]
const ticks = async (x: ReturnType<typeof setup>, n: number) => {
  for (let i = 0; i < n; i++) await x.tick()
}
const entry = (x: ReturnType<typeof setup>) =>
  JSON.parse(readFileSync(workersJsonPath(x.home), 'utf8')).threads.trip as Record<string, unknown>

describe('the account-switch question on a thread pane', () => {
  it('needs_you names it and the line names both accounts, not "something Talos does not type into"', async () => {
    const x = setup({ threads: NAMED })
    await live(x)
    x.host().screen = SCREEN // no coloured capture: not read exactly, so no card, only the line
    await ticks(x, WORKER_TIMING.dialog_settle_s + 2)
    expect((entry(x).needs_you as { kind: string }).kind).toBe('an account-switch question')
    expect(x.posts).toHaveLength(1)
    const line = x.posts[0]?.[1] ?? ''
    expect(line).toContain('waiting on an account-switch question')
    expect(line).toContain('a@example.com')
    expect(line).toContain('b@example.com')
    expect(line).not.toContain(NEEDS_YOU_UNTYPEABLE)
    expect(x.host().dialogKeys).toEqual([])
  })
  /** The pane as the real Select draws it: the cursor on `row`, moved by the keys a moment (`lagMs`) after they are sent. */
  const answeringPane = (x: ReturnType<typeof setup>, lagMs: number, opts: { confirmCursor?: number } = {}) => {
    const host = x.host()
    const rows = SCREEN.findIndex((r) => r.includes('Exit Claude Code'))
    let row = 0
    let stage: 'question' | 'confirm' | 'done' = 'question'
    const paint = () => {
      if (stage === 'done') {
        host.screen = null
        host.screenEscaped = null
        return
      }
      if (stage === 'confirm') {
        const c = opts.confirmCursor ?? 0
        host.screen = [
          '─'.repeat(40),
          ' Switch this session to b@example.com?',
          '',
          `${c === 0 ? ' ❯ ' : '   '}Continue`,
          `${c === 1 ? ' ❯ ' : '   '}Go back`,
          '',
          ' Enter to confirm · Esc to exit',
        ]
        host.screenEscaped = host.screen
        return
      }
      const plain = [...SCREEN]
      const coloured = [...COLOURED]
      for (let i = 0; i < 4; i++) {
        const p = SCREEN[rows + i] as string
        const bare = p.replace(/^\s*❯?\s*/, '')
        plain[rows + i] = i === row ? ` ❯ ${bare}` : `   ${bare}`
        coloured[rows + i] = i === row ? ` \u001b[38;5;153m❯ ${bare}\u001b[39m` : `   ${bare}`
      }
      host.screen = plain
      host.screenEscaped = coloured
    }
    paint()
    host.sendDialogKey = async (k: string) => {
      host.dialogKeys.push(k)
      setTimeout(() => {
        if (stage === 'question') {
          if (k === 'Enter') stage = 'confirm'
          else row = (row + (k === 'Down' ? 1 : 3)) % 4
        } else if (stage === 'confirm') {
          if (k === 'Enter') stage = 'done'
        }
        paint()
      }, lagMs)
      return 'sent' as const
    }
    return {
      stage: () => stage,
      row: () => row,
    }
  }

  it('read whole it is answered by Talos itself, a redraw late: the fourth row, then Continue, one quiet line, no card, nothing flagged', async () => {
    const x = setup({ threads: NAMED, loginHome: signedInHome() })
    await live(x)
    const pane = answeringPane(x, 30)
    await ticks(x, WORKER_TIMING.dialog_settle_s + 2)
    expect(x.host().dialogKeys).toEqual(['Down', 'Down', 'Down', 'Enter', 'Enter'])
    await new Promise((r) => setTimeout(r, t(100))) // the last redraw
    expect(pane.stage()).toBe('done')
    expect(entry(x).dialog ?? null).toBeNull()
    expect(entry(x).needs_you ?? null).toBeNull()
    expect(x.posts).toHaveLength(1)
    expect(x.posts[0]?.[1]).toBe("Answered an account-switch question: kept this thread's conversation.")
    expect(x.posts[0]?.[1]).not.toContain('example.com')
  })
  it('when it cannot finish (the screen after the row is not one it can answer) the thread line says the question waits, and no more keys go', async () => {
    const x = setup({ threads: NAMED, loginHome: signedInHome() })
    await live(x)
    answeringPane(x, 20, { confirmCursor: 1 })
    await ticks(x, WORKER_TIMING.dialog_settle_s + 2)
    expect(x.host().dialogKeys).toEqual(['Down', 'Down', 'Down', 'Enter'])
    expect(x.posts).toHaveLength(1)
    expect(x.posts[0]?.[1]).toContain('account-switch question')
    expect(x.posts[0]?.[1]).toContain('pressed nothing more')
  })
  it('when the pane does not move on the arrow, it is offered as a card with the one button, the line waits for the card, and nothing more is pressed', async () => {
    const x = setup({ threads: NAMED, loginHome: signedInHome() })
    await live(x)
    x.host().screen = SCREEN // a pane that never redraws: the arrow cannot be seen to land
    x.host().screenEscaped = COLOURED
    await ticks(x, WORKER_TIMING.dialog_settle_s + 1)
    expect(x.host().dialogKeys).toEqual(['Down'])
    await ticks(x, 3)
    const offered = (entry(x).dialog ?? null) as { kind: string; subject: string; options: string[] } | null
    expect(offered).toMatchObject({
      kind: 'account_switch',
      subject: 'a@example.com → b@example.com',
      options: ["Continue, and don't ask again for a@example.com → b@example.com"],
    })
    expect(x.posts).toHaveLength(0)
    await ticks(x, DIALOG_CARD_WAIT_MS / 1000)
    expect(x.posts).toHaveLength(1)
    expect(x.posts[0]?.[1]).toContain('account-switch question')
    expect(x.host().dialogKeys).toEqual(['Down'])
  })
  // the thread's login environment decides it: an account that is no earlier sign-in is never answered for, and no key is sent
  for (const [name, emails] of [
    ['the started-as account is not an earlier sign-in', ['b@example.com']],
    ['the logged-in-as account is not an earlier sign-in', ['a@example.com']],
    ['no backups at all', []],
  ] as const)
    it(`${name}: no key is sent and the card stands`, async () => {
      const x = setup({ threads: NAMED, loginHome: signedInHome([...emails]) })
      await live(x)
      const pane = answeringPane(x, 20)
      await ticks(x, WORKER_TIMING.dialog_settle_s + 3)
      expect(x.host().dialogKeys).toEqual([])
      expect(pane.stage()).toBe('question')
      expect(entry(x).dialog).toMatchObject({ kind: 'account_switch', subject: 'a@example.com → b@example.com' })
    })
})
