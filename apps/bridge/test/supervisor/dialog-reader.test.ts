// gate-reads: apps/desktop/Tests/Fixtures/*
// The dialog reader and the prompt detector against the Mac's real Claude Code captures (apps/desktop/Tests/Fixtures; their
// READMEs say where each came from). The cases are those of DialogReaderTests.swift, PromptDetectorTests.swift and
// PromptDetectorReviewTests.swift; a case that changes rows of a real capture says SYNTHETIC, as the Swift does.
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { detectPrompt, readDialog } from '../../src/supervisor/dialog-reader.ts'
import { liveDialog } from '../../src/supervisor/screen.ts'
import { parseCapture } from '../../src/supervisor/tmux-commands.ts'

const FIX = resolve(import.meta.dir, '../../../desktop/Tests/Fixtures')
const CAP = 'real-2.1.319/needs-you-capture'
/** As the Swift's RealScreens.rows: the `.txt` file through `TmuxCommands.parseCapture`. */
const rows = (name: string, dir = 'real-2.1.318') =>
  parseCapture(readFileSync(resolve(FIX, dir, `${name}.txt`), 'utf8'))
const nyRows = (name: string, dir = CAP) => rows(name, dir)
const escaped = (name: string, dir = CAP) => rows(`${name}.ansi`, dir)

const TRUST_OPTIONS = ['No, exit', 'Yes, I trust this folder']

/** The folder path row of a trust capture, as the dialog draws it (an independent read of the same file). */
const pathRow = (r: string[]) => r.find((x) => x.startsWith(' /'))?.trim() ?? null

/** SYNTHETIC: a real screen with each matching row replaced by `next`. */
const replacing = (r: string[], match: (row: string) => boolean, next: string[]) =>
  r.flatMap((x) => (match(x) ? next : [x]))

const must = <T>(v: T | null | undefined): T => {
  expect(v).toBeDefined()
  expect(v).not.toBeNull()
  return v as T
}

describe('DialogReader reads the known dialogs', () => {
  const trust: [string, number][] = [
    ['01-trust-first', 0],
    ['02-trust-down', 1],
    ['03-trust-down2', 0],
    ['04-trust-up', 1],
    ['05-trust-first', 0],
    ['06-trust-after-2', 0],
    ['07-trust-after-2-later', 0],
    ['08-trust-first', 0],
    ['09-trust-on-yes', 1],
    ['12-trust-first', 0],
  ]
  for (const [name, cursor] of trust)
    it(`the real 2.1.319 trust capture ${name} is read with its cursor on ${cursor}`, () => {
      const r = nyRows(name)
      const d = must(readDialog(r, escaped(name)))
      expect(d.kind).toBe('trust')
      expect(d.options).toEqual(TRUST_OPTIONS)
      expect(d.cursor).toBe(cursor)
      expect(d.subject).toBe(pathRow(r))
      expect(d.subject?.startsWith('/private/tmp/tcap-ny-proj.')).toBe(true)
      // the same without the colours
      expect(readDialog(r)).toEqual(d)
    })

  it('the real bypass disclaimer is read: no subject, its two exact rows, the cursor on "No, exit"', () => {
    const r = rows('bypass-disclaimer')
    expect(liveDialog(r).kind).toBe('bypass_disclaimer') // control: it is a known dialog
    expect(readDialog(r)).toEqual({ kind: 'bypass', subject: null, options: ['No, exit', 'Yes, I accept'], cursor: 0 })
  })

  it('SYNTHETIC: a bypass disclaimer with a changed, extra or missing row is not read, so no card and no key', () => {
    const r = rows('bypass-disclaimer')
    expect(readDialog(r)).not.toBeNull() // control
    expect(readDialog(replacing(r, (x) => x === '    Yes, I accept', ['    Yes, I accept everything']))).toBeNull()
    expect(readDialog(replacing(r, (x) => x === '    Yes, I accept', ['    Yes, I accept', '    Maybe']))).toBeNull()
    expect(readDialog(r.filter((x) => !x.includes('Yes, I accept')))).toBeNull()
    // the same words quoted in a conversation (no frame rule, no cursor) are no dialog
    expect(
      readDialog(['⏺ the disclaimer says: WARNING: Claude Code running in Bypass Permissions mode', '  Yes, I accept']),
    ).toBeNull()
    // the title gone (a screen cut at the top)
    expect(readDialog(r.filter((x) => !x.includes('WARNING: Claude Code running')))).toBeNull()
  })
})

// ---- the prompt detector --------------------------------------------------------------------------------------------------------

const detect = (name: string) => must(detectPrompt(rows(name)))

describe('PromptDetector on real captures', () => {
  for (const [name, kind, question, footer] of [
    ['bash-permission', 'bash_command', 'Do you want to proceed?', true],
    ['bash-permission-cursor2', 'bash_command', 'Do you want to proceed?', true],
    ['write-permission', 'file_create', 'Do you want to create notes.txt?', true],
    ['askuser-select', 'question', 'Which color do you prefer?', true],
    ['onboarding-theme', 'other', 'Choose the text style that looks best with your terminal', false],
  ] as const)
    it(`${name} is a ${kind} prompt`, () => {
      const p = detect(name)
      expect(p.kind).toBe(kind)
      expect(p.question).toBe(question)
      expect(p.footer).toBe(footer)
    })

  // the idle box, the turn that just ended, the interrupted one, a reply that quotes a prompt, "Press Enter to continue"
  for (const name of [
    'idle-input-auto',
    'idle-input-manual',
    'turn-done',
    'after-esc',
    'reply-quotes-prompt',
    'onboarding-security-notes',
    'empty-input',
    'draft-input',
  ])
    it(`${name} is not a prompt`, () => expect(detectPrompt(rows(name))).toBeNull())
})
